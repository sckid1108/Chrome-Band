// Pure HTML rendering helpers for Chrome-Band (Vanilla ES Module).
// Every dynamic value interpolated into HTML is strictly escaped via esc().

export function esc(val) {
  return String(val ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

export function formatRelativeTime(ts) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  const days = Math.floor(diffSec / 86400);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

function extractHostFromUrl(domainOrUrl) {
  const s = String(domainOrUrl || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    try {
      return new URL(s).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      return '';
    }
  }
  return s.toLowerCase().replace(/^www\./, '').split('/')[0];
}

export function renderFavicon(favIconUrl, domain = '', bridgePort = 47821) {
  const host = extractHostFromUrl(domain);
  const letter = (host || '?').replace(/^[^a-z0-9]/i, '')[0] || '?';
  const fallbackSpan = `<span style="display:none" class="w-4 h-4 rounded-sm shrink-0 bg-base-300 text-[9px] font-bold items-center justify-center uppercase opacity-75">${esc(letter)}</span>`;

  const proxyUrl = host && /^[a-z0-9.-]+$/.test(host)
    ? `http://127.0.0.1:${bridgePort}/favicon?domain=${encodeURIComponent(host)}`
    : '';

  if (favIconUrl && /^https?:|^data:image\//i.test(favIconUrl)) {
    const onErr = proxyUrl
      ? `if(!this.dataset.fb){this.dataset.fb='1';this.src='${esc(proxyUrl)}';}else{this.style.display='none';this.nextElementSibling.style.display='flex';}`
      : `this.style.display='none';this.nextElementSibling.style.display='flex';`;
    return `<img src="${esc(favIconUrl)}" alt="" class="w-4 h-4 rounded-sm shrink-0 bg-base-300 object-contain" loading="lazy" onerror="${onErr}" />${fallbackSpan}`;
  }

  if (proxyUrl) {
    return `<img src="${esc(proxyUrl)}" alt="" class="w-4 h-4 rounded-sm shrink-0 bg-base-300 object-contain" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" />${fallbackSpan}`;
  }

  return `<span class="w-4 h-4 rounded-sm shrink-0 bg-base-300 text-[9px] font-bold flex items-center justify-center uppercase opacity-75">${esc(letter)}</span>`;
}

export function formatSnoozeTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const tmrw = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const isTmrw = d.toDateString() === tmrw.toDateString();
  const timeStr = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return `Today ${timeStr}`;
  if (isTmrw) return `Tomorrow ${timeStr}`;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${timeStr}`;
}

export function renderWatchStatusIcon(status = 'idle', itemId = '', snoozeUntil = null) {
  const idAttr = itemId ? `data-id="${esc(itemId)}"` : '';
  if (status === 'updated') {
    return `<button type="button" data-action="open-diff" ${idAttr} title="Updated! Click to inspect Before/After Diff" class="inline-flex items-center justify-center w-5 h-5 rounded-full bg-success/20 text-success text-[10px] font-bold cursor-pointer hover:bg-success/30 animate-pulse">●</button>`;
  }
  if (status === 'snoozed' || snoozeUntil) {
    const label = snoozeUntil ? `Snoozed until ${formatSnoozeTime(snoozeUntil)} — click to edit or clear` : 'Snoozed — click to edit';
    return `<button type="button" data-action="open-snooze-modal" ${idAttr} title="${esc(label)}" class="inline-flex items-center justify-center w-5 h-5 rounded-full bg-warning/20 text-warning text-[10px] cursor-pointer hover:bg-warning/30">⏰</button>`;
  }
  if (status === 'watching') {
    return `<button type="button" data-action="open-watch-config" ${idAttr} title="Watching in Scanner — click to configure" class="inline-flex items-center justify-center w-5 h-5 rounded-full bg-primary/15 text-primary text-[10px] cursor-pointer hover:bg-primary/25">◉</button>`;
  }
  if (status === 'error') {
    return `<button type="button" data-action="open-watch-config" ${idAttr} title="Link health error / 404 — click to inspect" class="inline-flex items-center justify-center w-5 h-5 rounded-full bg-error/20 text-error text-[10px] font-bold cursor-pointer hover:bg-error/30">!</button>`;
  }
  return `<button type="button" data-action="open-watch-config" ${idAttr} title="Not watched — click to Add to Scanner" class="inline-flex items-center justify-center w-5 h-5 rounded-full text-base-content/25 hover:text-primary text-[10px] cursor-pointer">○</button>`;
}

const GROUP_COLOR_MAP = {
  blue: 'badge-info',
  cyan: 'badge-info',
  green: 'badge-success',
  yellow: 'badge-warning',
  orange: 'badge-warning',
  red: 'badge-error',
  pink: 'badge-secondary',
  purple: 'badge-primary',
  grey: 'badge-ghost',
};

export function formatMemoryGiB(gibValue) {
  const n = Number(gibValue);
  if (!Number.isFinite(n) || n < 0) return '0.00 GiB';
  return `${n.toFixed(2)} GiB`;
}

export function formatMemoryGb(gbValue) {
  return formatMemoryGiB(gbValue);
}

export function classifyChromeRamLevel(gbValue) {
  const n = Number(gbValue) || 0;
  if (n >= 6.0) return 'high';
  if (n >= 3.0) return 'med';
  return 'ok';
}

// Formats live Chrome RAM + CPU % + System Physical RAM for the native Windows title bar.
export function formatWindowTitleTelemetry(chromeMemory, baseTitle = 'Chrome-Band') {
  if (!chromeMemory || typeof chromeMemory !== 'object') return baseTitle;
  const parts = [];

  if (chromeMemory.available) {
    const privGiB = Math.max(0, Number(chromeMemory.privateGiB ?? chromeMemory.gb) || 0);
    parts.push(`Chr ${privGiB.toFixed(2)} GB`);
  } else if (chromeMemory.status === 'access-denied') {
    parts.push('Chr --');
  }

  if (chromeMemory.cpuAvailable && chromeMemory.cpuPercent !== null && Number.isFinite(Number(chromeMemory.cpuPercent))) {
    const cpuPct = Math.round(Math.max(0, Math.min(100, Number(chromeMemory.cpuPercent))));
    parts.push(`CPU ${cpuPct}%`);
  }

  const totalSysGiB = Number(chromeMemory.totalSystemGiB ?? chromeMemory.totalSystemGb) || 0;
  const usedSysGiB = Math.max(0, Number(chromeMemory.usedSystemGiB ?? chromeMemory.usedSystemGb) || 0);
  if (totalSysGiB > 0) {
    parts.push(`RAM ${usedSysGiB.toFixed(1)}/${Math.round(totalSysGiB)} GB`);
  }

  return parts.length > 0 ? `${baseTitle} — ${parts.join(' · ')}` : baseTitle;
}

export function renderChromeRamCard(chromeMemory, live, ramPeakGb = 0) {
  if (!chromeMemory?.available) return '';
  const status = String(chromeMemory.status || 'ok');
  const privGiB = Number(chromeMemory.privateGiB ?? chromeMemory.gb) || 0;
  const wsGiB = Number(chromeMemory.workingSetGiB ?? chromeMemory.workingSetGb) || 0;
  const sysGiB = Number(chromeMemory.totalSystemGiB ?? chromeMemory.totalSystemGb) || 0;
  const wsPct = Number(chromeMemory.workingSetPercentOfSystem ?? chromeMemory.percentOfSystem) || 0;
  const sampled = Number(chromeMemory.sampledCount ?? chromeMemory.processCount) || 0;
  const matched = Number(chromeMemory.matchedCount ?? sampled) || 0;
  const failed = Number(chromeMemory.failedCount) || 0;
  const lvl = classifyChromeRamLevel(privGiB);

  const badgeCls =
    lvl === 'high'
      ? 'bg-error/15 text-error'
      : lvl === 'med'
        ? 'bg-warning/15 text-warning'
        : 'bg-success/15 text-success';
  const valCls =
    lvl === 'high' ? 'text-error' : lvl === 'med' ? 'text-warning' : 'text-success';
  const barCls =
    lvl === 'high' ? 'bg-error' : lvl === 'med' ? 'bg-warning' : 'bg-success';

  const allTabs = live?.tabs || [];
  const frozenCount = allTabs.filter((t) => t.discarded).length;
  const activeCount = Math.max(0, allTabs.length - frozenCount);
  const discardableCount = allTabs.filter((t) => !t.active && !t.pinned && !t.audible && !t.discarded).length;

  const isCompleteSample = status === 'ok' && sampled > 0;
  const deltaVsPeak = isCompleteSample ? Math.max(0, (Number(ramPeakGb) || 0) - privGiB) : 0;
  const deltaBadge =
    deltaVsPeak >= 0.05
      ? `<span class="badge badge-xs badge-success badge-soft font-mono tabular-nums" title="Change since session peak (${formatMemoryGiB(ramPeakGb)}) across all Chrome processes">-${formatMemoryGiB(deltaVsPeak)} vs peak</span>`
      : status === 'partial'
        ? `<span class="badge badge-xs badge-warning badge-soft" title="Read ${sampled} of ${matched} chrome.exe processes (${failed} inaccessible)">Partial</span>`
        : '';

  const barWidth = Math.max(sampled > 0 ? 4 : 0, Math.min(100, wsPct));
  const procText =
    status === 'partial'
      ? `${sampled}/${matched} procs`
      : `${sampled} proc${sampled === 1 ? '' : 's'}`;
  const sysLabel = sysGiB > 0 ? `WS ${formatMemoryGiB(wsGiB)} / ${Math.round(sysGiB)} GiB` : `WS ${formatMemoryGiB(wsGiB)}`;
  const tooltip = [
    `Chrome Private Commit: ${formatMemoryGiB(privGiB)} (${sampled}/${matched} chrome.exe processes)`,
    `Working Set (incl. shared DLLs): ${formatMemoryGiB(wsGiB)}`,
    sysGiB > 0 ? `Installed Physical RAM: ${sysGiB.toFixed(1)} GiB (Working Set ${wsPct.toFixed(1)}%)` : '',
    failed > 0 ? `${failed} process(es) could not be queried` : '',
    'Units are binary GiB (2^30 bytes), measured locally via Windows kernel32.',
  ]
    .filter(Boolean)
    .join(' · ');

  return `
    <section id="liveChromeRamCard" class="card bg-base-100 border border-base-300 shadow-xs" title="${esc(tooltip)}">
      <div class="px-2.5 py-2 flex flex-col gap-1.5">
        <div class="flex items-center justify-between gap-1.5">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="w-6 h-6 rounded-md inline-flex items-center justify-center shrink-0 ${badgeCls}" aria-hidden="true">
              <svg xmlns="http://www.w3.org/2000/svg" class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 8.5A1.5 1.5 0 0 1 4.5 7h15A1.5 1.5 0 0 1 21 8.5v7a1.5 1.5 0 0 1-1.5 1.5h-5.8a1 1 0 0 1-.8-.4l-.4-.6a.6.6 0 0 0-1 0l-.4.6a1 1 0 0 1-.8.4H4.5A1.5 1.5 0 0 1 3 15.5v-7Z" />
                <rect x="6" y="10" width="2.8" height="3.6" rx="0.4" fill="currentColor" stroke="none" />
                <rect x="10.6" y="10" width="2.8" height="3.6" rx="0.4" fill="currentColor" stroke="none" />
                <rect x="15.2" y="10" width="2.8" height="3.6" rx="0.4" fill="currentColor" stroke="none" />
                <path d="M6 17v2.4M8.5 17v2.4M15.5 17v2.4M18 17v2.4" />
              </svg>
            </span>
            <span class="text-[11px] font-semibold opacity-65 shrink-0">Chrome RAM</span>
            <span class="text-sm font-extrabold font-mono tabular-nums tracking-tight ${valCls}">${esc(formatMemoryGiB(privGiB))}</span>
            ${deltaBadge}
          </div>
          <button
            type="button"
            data-action="freeze-inactive-tabs"
            class="btn btn-ghost btn-xs h-6 min-h-0 px-1.5 text-[11px] shrink-0"
            ${discardableCount === 0 ? 'disabled' : ''}
            title="${discardableCount > 0 ? `Discard ${discardableCount} inactive, non-pinned, non-audible Chrome tab(s) from memory (tabs stay in your tab bar and reload when clicked)` : 'No inactive unpinned tabs available to discard'}"
          >Zzz Discard${discardableCount > 0 ? ` (${discardableCount})` : ''}</button>
        </div>
        <div class="w-full h-1.5 rounded-full bg-base-200 overflow-hidden">
          <div class="h-full rounded-full transition-all duration-200 ${barCls}" style="width:${barWidth.toFixed(1)}%"></div>
        </div>
        <div class="flex items-center justify-between gap-2 text-[10px] opacity-60 font-mono tabular-nums">
          <span class="truncate">${esc(procText)} · ${esc(sysLabel)}</span>
          <span class="shrink-0">${frozenCount} discarded · ${activeCount} active</span>
        </div>
      </div>
    </section>`;
}

export function renderLiveTabsView(live, search, bridgePort = 47821, semanticCtx = {}) {
  if (!live?.connected) {
    return `
      <div class="card bg-base-100 border border-base-300 shadow-sm">
        <div class="card-body p-4 text-center items-center gap-2">
          <img src="assets/logo.png" alt="Chrome-Band" class="w-12 h-12 rounded-xl opacity-90" />
          <h3 class="font-semibold text-sm">Connect the Chrome-Band Extension</h3>
          <p class="text-xs opacity-70 max-w-xs">
            Load the <code class="font-mono">extension/</code> folder as an unpacked Chrome extension, then paste your Pairing Token from Settings to see and manage open Chrome tabs live.
          </p>
          <button data-action="open-settings" class="btn btn-primary btn-xs mt-1" title="Open Settings to view and copy your Pairing Token">Open Pairing Settings</button>
        </div>
      </div>`;
  }

  const q = (search || '').trim().toLowerCase();
  const liveScores = semanticCtx?.liveScores instanceof Map ? semanticCtx.liveScores : null;
  const liveSuggestions = semanticCtx?.liveSuggestions instanceof Map ? semanticCtx.liveSuggestions : null;

  const tabs = (live.tabs || []).filter((t) => {
    if (!q) return true;
    const kw =
      (t.title || '').toLowerCase().includes(q) ||
      (t.url || '').toLowerCase().includes(q) ||
      (t.domain || '').toLowerCase().includes(q) ||
      (t.groupTitle || '').toLowerCase().includes(q);
    return kw || (liveScores ? liveScores.has(t.id) : false);
  });

  if (q && liveScores && liveScores.size > 0) {
    tabs.sort((a, b) => (liveScores.get(b.id) || 0) - (liveScores.get(a.id) || 0));
  }

  if (tabs.length === 0) {
    return `<div class="text-center py-8 text-xs opacity-60">No matching open tabs in Chrome.</div>`;
  }

  // Group live tabs by Chrome Window
  const byWin = new Map();
  for (const t of tabs) {
    if (!byWin.has(t.windowId)) byWin.set(t.windowId, []);
    byWin.get(t.windowId).push(t);
  }

  let winIdx = 0;
  return Array.from(byWin.entries())
    .map(([winId, winTabs]) => {
      winIdx++;
      const rows = winTabs
        .map((t) => {
          const grpBadge = t.groupTitle
            ? `<span class="badge badge-xs ${GROUP_COLOR_MAP[t.groupColor] || 'badge-ghost'}">${esc(t.groupTitle)}</span>`
            : '';
          const statePills = [
            t.pinned ? `<span class="badge badge-xs badge-neutral" title="Pinned">Pin</span>` : '',
            t.discarded ? `<span class="badge badge-xs badge-info badge-soft" title="Sleeping / Discarded in Chrome">Zzz</span>` : '',
            t.isDuplicate ? `<span class="badge badge-xs badge-warning badge-soft" title="Duplicate URL">Dup</span>` : '',
          ].filter(Boolean).join('');

          const semPct = q && liveScores ? liveScores.get(t.id) : null;
          const semBadge = semPct
            ? `<span class="badge badge-xs badge-primary badge-soft font-mono" title="Semantic match via local bge-small-en-v1.5 (${semPct}%)">✨ ${semPct}%</span>`
            : '';
          const sug = liveSuggestions ? liveSuggestions.get(t.id) : null;
          const sugHtml = sug
            ? `<div class="flex items-center gap-1 mt-1">
                 <button data-action="apply-live-suggestion" data-tab-id="${t.id}" data-folder-id="${esc(sug.folderId)}" class="badge badge-xs badge-primary badge-outline cursor-pointer hover:badge-primary gap-0.5" title="1-click: stash &amp; close this Chrome tab into Inbox → ${esc(sug.folderName)} (${sug.scorePct}% semantic match)">💡 → ${esc(sug.folderName)} (${sug.scorePct}%)</button>
                 <button data-action="dismiss-suggestion" data-key="live:${t.id}" class="text-[10px] opacity-45 hover:opacity-100 cursor-pointer px-0.5" title="Dismiss folder suggestion">✕</button>
               </div>`
            : '';

          return `
            <div
              data-ctx-type="live-tab"
              data-tab-id="${t.id}"
              data-window-id="${t.windowId}"
              data-tab-title="${esc(t.title)}"
              data-tab-url="${esc(t.url)}"
              data-discarded="${t.discarded ? 'true' : 'false'}"
              data-active="${t.active ? 'true' : 'false'}"
              class="group flex items-start gap-2 px-2 py-1.5 rounded-lg hover:bg-base-200/90 transition-colors border border-transparent hover:border-base-300 ${t.active ? 'bg-primary/10 border-primary/25' : ''}"
              title="Click to switch in Chrome · Right-click for Add to Inbox Folder &amp; more — ${esc(t.url)}"
            >
              <div class="pt-0.5">${renderFavicon(t.favIconUrl, t.domain, bridgePort)}</div>
              <div class="min-w-0 flex-1">
                <div class="cursor-pointer" data-action="focus-live-tab" data-tab-id="${t.id}" data-window-id="${t.windowId}" title="Click to switch to this tab in Chrome — ${esc(t.url)}">
                  <div class="text-xs font-medium leading-snug truncate ${t.discarded ? 'opacity-65' : ''}">${esc(t.title)}</div>
                  <div class="flex items-center flex-wrap gap-1 mt-0.5">
                    <span class="text-[10px] opacity-55 truncate max-w-[140px]">${esc(t.domain || t.url)}</span>
                    ${semBadge}
                    ${grpBadge}
                    ${statePills}
                  </div>
                </div>
                ${sugHtml}
              </div>
              <div class="flex items-center gap-0.5 shrink-0 opacity-80 group-hover:opacity-100">
                ${!t.discarded && !t.active ? `<button data-action="discard-live-tab" data-tab-id="${t.id}" class="btn btn-ghost btn-xs px-1 h-6 min-h-0" title="Freeze / Sleep tab in Chrome to free RAM while keeping it in your tab bar">Zzz</button>` : ''}
                <button data-action="stash-live-tab" data-tab-id="${t.id}" class="btn btn-primary btn-soft btn-xs px-1.5 h-6 min-h-0" title="Save to Tab Inbox and close this tab in Chrome">Stash</button>
                <button data-action="close-live-tab" data-tab-id="${t.id}" class="btn btn-ghost btn-xs btn-square h-6 w-6 min-h-0 text-error/80 hover:text-error" title="Close this tab in Chrome without stashing">✕</button>
              </div>
            </div>`;
        })
        .join('');

      return `
        <section class="card bg-base-100 border border-base-300 shadow-xs">
          <div class="px-2.5 py-1.5 border-b border-base-300 flex items-center justify-between gap-2 bg-base-100 rounded-t-box">
            <div class="text-[11px] font-semibold flex items-center gap-1.5">
              <span>Window ${winIdx}</span>
              <span class="badge badge-xs badge-ghost" title="${winTabs.length} open tabs in this window">${winTabs.length}</span>
            </div>
            <div class="flex items-center gap-1">
              <button data-action="save-window-session" data-window-id="${winId}" data-close="false" class="btn btn-ghost btn-xs h-5 min-h-0 px-1.5 text-[10px]" title="Save all tabs in this window as a named Session (keeps window open)">Save Session</button>
              <button data-action="save-window-session" data-window-id="${winId}" data-close="true" class="btn btn-warning btn-soft btn-xs h-5 min-h-0 px-1.5 text-[10px]" title="Save all tabs in this window as a Session and close non-pinned tabs to free RAM">Sweep</button>
            </div>
          </div>
          <div class="p-1 space-y-0.5">${rows}</div>
        </section>`;
    })
    .join('');
}

export function alphaCompare(a, b) {
  return String(a || '').localeCompare(String(b || ''), undefined, {
    sensitivity: 'base',
    numeric: true,
  });
}

export function renderItemsList(items, { space, folderMap, emptyTitle, emptyHint, bridgePort = 47821 }) {
  if (!items || items.length === 0) {
    return `
      <div class="card bg-base-100 border border-base-300">
        <div class="card-body p-5 text-center items-center gap-1">
          <div class="text-xs font-semibold opacity-80">${esc(emptyTitle)}</div>
          <p class="text-[11px] opacity-60">${esc(emptyHint)}</p>
        </div>
      </div>`;
  }

  const sortedItems = [...items].sort((a, b) => alphaCompare(a.title, b.title) || alphaCompare(a.url, b.url));
  return sortedItems
    .map((item) => {
      const folderName = item.folder_id ? folderMap.get(item.folder_id)?.name : null;
      const tagsHtml = (item.tags || [])
        .map((t) => `<button data-action="filter-tag" data-tag="${esc(t.name)}" class="badge badge-xs badge-primary badge-soft cursor-pointer" title="Filter by tag #${esc(t.name)}">#${esc(t.name)}</button>`)
        .join('');

      const noteHtml = item.note
        ? `<div class="text-[11px] opacity-80 mt-1 bg-base-200/80 rounded px-2 py-1 selectable">${esc(item.note)}</div>`
        : '';

      const highlightHtml = item.highlight_text
        ? `<blockquote class="text-[11px] opacity-75 italic mt-1 border-l-2 border-primary pl-2 line-clamp-2 selectable">"${esc(item.highlight_text)}"</blockquote>`
        : '';

      const moveBtn =
        space === 'inbox'
          ? `<button data-action="open-move-bookmark" data-id="${esc(item.id)}" class="btn btn-ghost btn-xs h-6 min-h-0 px-1.5" title="Move this link into Chrome Bookmarks (syncs directly to Chrome)">★ Mark</button>`
          : '';

      return `
        <article class="card bg-base-100 border border-base-300 hover:border-primary/40 transition-colors shadow-xs">
          <div class="p-2.5 flex flex-col gap-1">
            <div class="flex items-start gap-2">
              <div class="pt-0.5">${renderFavicon(item.fav_icon_url, item.domain || item.url, bridgePort)}</div>
              <div class="min-w-0 flex-1 cursor-pointer" data-action="open-url" data-url="${esc(item.url)}" title="Click to open in Chrome — ${esc(item.url)}">
                <div class="text-xs font-medium leading-snug line-clamp-2 hover:text-primary transition-colors">${esc(item.title)}</div>
                <div class="flex items-center flex-wrap gap-1.5 mt-0.5 text-[10px] opacity-60">
                  <span class="truncate max-w-[155px]">${esc(item.domain || item.url)}</span>
                  ${folderName ? `<span class="badge badge-xs badge-ghost" title="Folder: ${esc(folderName)}">${esc(folderName)}</span>` : ''}
                  <span>${esc(formatRelativeTime(item.updated_at || item.created_at))}</span>
                </div>
              </div>
              <div class="pt-0.5 shrink-0">${renderWatchStatusIcon(item.watch_status)}</div>
            </div>

            ${noteHtml}
            ${highlightHtml}

            <div class="flex items-center justify-between gap-1 pt-1 mt-0.5 border-t border-base-200">
              <div class="flex items-center flex-wrap gap-1 min-w-0">${tagsHtml}</div>
              <div class="flex items-center gap-0.5 shrink-0">
                ${moveBtn}
                <button data-action="edit-item" data-id="${esc(item.id)}" class="btn btn-ghost btn-xs h-6 min-h-0 px-1.5" title="Edit title, URL, folder, note, or tags">Edit</button>
                <button data-action="delete-item" data-id="${esc(item.id)}" class="btn btn-ghost btn-xs h-6 min-h-0 px-1.5 text-error/80 hover:text-error" title="${space === 'bookmark' ? 'Delete bookmark from Chrome-Band and Chrome' : 'Delete from Tab Inbox'}">✕</button>
              </div>
            </div>
          </div>
        </article>`;
    })
    .join('');
}

const PROTECTED_ROOT_CHROME_IDS = new Set(['0', '1', '2', '3']);

export function renderInboxTreeView(
  folders,
  items,
  { expandedIds, selectedFolderId, search = '', activeTag = null, bridgePort = 47821, semanticScores = null, inboxSuggestions = null }
) {
  const q = (search || '').trim().toLowerCase();
  const folderList = folders || [];
  const itemList = items || [];

  const nodeMap = new Map();
  for (const f of folderList) {
    nodeMap.set(f.id, {
      ...f,
      isUnsorted: false,
      subfolders: [],
      links: [],
    });
  }

  const unsortedNode = {
    id: '__unsorted__',
    name: 'Unsorted',
    isUnsorted: true,
    subfolders: [],
    links: [],
  };

  const userRootFolders = [];
  for (const node of nodeMap.values()) {
    if (node.parent_id && nodeMap.has(node.parent_id)) {
      nodeMap.get(node.parent_id).subfolders.push(node);
    } else {
      userRootFolders.push(node);
    }
  }

  for (const it of itemList) {
    if (activeTag && !(it.tags || []).some((t) => t.name === activeTag)) continue;
    if (it.folder_id && nodeMap.has(it.folder_id)) {
      nodeMap.get(it.folder_id).links.push(it);
    } else {
      unsortedNode.links.push(it);
    }
  }

  const sortInboxBranch = (arr) => {
    arr.sort((a, b) => alphaCompare(a.name, b.name));
    for (const f of arr) {
      f.links.sort((a, b) => alphaCompare(a.title, b.title) || alphaCompare(a.url, b.url));
      sortInboxBranch(f.subfolders);
    }
  };
  unsortedNode.links.sort((a, b) => alphaCompare(a.title, b.title) || alphaCompare(a.url, b.url));
  sortInboxBranch(userRootFolders);

  const rootFolders = [unsortedNode, ...userRootFolders];

  const itemMatches = (it) => {
    if (!q) return true;
    const kw =
      (it.title || '').toLowerCase().includes(q) ||
      (it.url || '').toLowerCase().includes(q) ||
      (it.domain || '').toLowerCase().includes(q) ||
      (it.note || '').toLowerCase().includes(q) ||
      (it.highlight_text || '').toLowerCase().includes(q) ||
      (it.summary || '').toLowerCase().includes(q) ||
      (it.tags || []).some((t) => t.name.includes(q));
    return kw || (semanticScores ? semanticScores.has(it.id) : false);
  };

  const countFolderLinks = (node) => {
    let total = node.links.filter(itemMatches).length;
    for (const sf of node.subfolders) total += countFolderLinks(sf);
    return total;
  };

  const folderMatches = (node) => {
    if (!q && !activeTag) return true;
    if (q && (node.name || '').toLowerCase().includes(q) && !activeTag) return true;
    if (node.links.some(itemMatches)) return true;
    return node.subfolders.some(folderMatches);
  };

  const renderLinkRow = (it, depth) => {
    const pad = depth * 12 + 16;
    const tagBadges = (it.tags || [])
      .slice(0, 3)
      .map((t) => `<button data-action="filter-tag" data-tag="${esc(t.name)}" class="badge badge-xs badge-primary badge-soft cursor-pointer" title="Filter by #${esc(t.name)}">#${esc(t.name)}</button>`)
      .join('');
    const noteBadge = it.note
      ? `<span class="badge badge-xs badge-ghost" title="Note: ${esc(it.note)}">✎</span>`
      : '';
    const hlBadge = it.highlight_text
      ? `<span class="badge badge-xs badge-ghost" title="Highlight: ${esc(it.highlight_text)}">❝</span>`
      : '';
    const sumBadge = it.summary
      ? `<button data-action="open-reader" data-id="${esc(it.id)}" class="badge badge-xs badge-primary badge-soft cursor-pointer" title="Local AI Summary (click to read): ${esc(it.summary.slice(0, 220))}">✨</button>`
      : '';
    const semPct = q && semanticScores ? semanticScores.get(it.id) : null;
    const semBadge = semPct
      ? `<span class="badge badge-xs badge-primary badge-soft font-mono" title="Semantic match via local bge-small-en-v1.5 (${semPct}%)">✨ ${semPct}%</span>`
      : '';

    const sug = !it.folder_id && inboxSuggestions ? inboxSuggestions.get(it.id) : null;
    const sugChips = sug
      ? `<div class="flex items-center flex-wrap gap-1 mt-1">
           ${sug.folderId ? `<button data-action="apply-inbox-folder-suggestion" data-id="${esc(it.id)}" data-folder-id="${esc(sug.folderId)}" class="badge badge-xs badge-primary badge-outline cursor-pointer hover:badge-primary gap-0.5" title="1-click: move to Inbox → ${esc(sug.folderName)} (${sug.scorePct}% semantic centroid match)">💡 → ${esc(sug.folderName)} (${sug.scorePct}%)</button>` : ''}
           ${(sug.tags || []).map((t) => `<button data-action="apply-tag-suggestion" data-id="${esc(it.id)}" data-tag="${esc(t.name)}" class="badge badge-xs badge-ghost border border-base-300 cursor-pointer hover:badge-primary" title="1-click: add suggested tag #${esc(t.name)} (${t.scorePct}% match)">+ #${esc(t.name)}</button>`).join('')}
           <button data-action="dismiss-suggestion" data-key="${esc(it.id)}" class="text-[10px] opacity-45 hover:opacity-100 cursor-pointer px-0.5" title="Dismiss suggestion for this link">✕</button>
         </div>`
      : '';

    return `
      <div
        data-drag-type="inbox-item"
        data-drag-id="${esc(it.id)}"
        data-drag-label="${esc(it.title)}"
        data-ctx-type="inbox-item"
        data-ctx-id="${esc(it.id)}"
        data-drop-folder-id="${esc(it.folder_id || '__unsorted__')}"
        style="padding-left:${pad}px"
        class="group flex items-start gap-1.5 pr-1.5 py-1 rounded-md hover:bg-base-200/90 transition-colors border-2 border-transparent select-none"
        title="Click to open · Drag to move · Right-click for menu — ${esc(it.url)}"
      >
        <div class="shrink-0 pt-0.5 pointer-events-none">${renderFavicon(it.fav_icon_url, it.domain || it.url, bridgePort)}</div>
        <div class="min-w-0 flex-1">
          <div class="cursor-pointer" data-action="open-url" data-url="${esc(it.url)}">
            <div class="text-xs font-medium leading-tight truncate hover:text-primary">${esc(it.title)}</div>
            <div class="flex items-center flex-wrap gap-1 mt-0.5">
              <span class="text-[10px] opacity-55 truncate max-w-[155px]">${esc(it.domain || it.url)}</span>
              ${semBadge}
              ${sumBadge}
              ${noteBadge}
              ${hlBadge}
              ${tagBadges}
            </div>
          </div>
          ${sugChips}
        </div>
        <div class="shrink-0 pt-0.5">${renderWatchStatusIcon(it.watch_status, it.id, it.snooze_until)}</div>
      </div>`;
  };

  const renderFolderBranch = (node, depth) => {
    if (!folderMatches(node)) return '';
    const pad = depth * 12 + 4;
    const isExpanded = q || activeTag ? true : expandedIds.has(node.id);
    const isSelected = selectedFolderId === node.id;
    const linkCount = countFolderLinks(node);

    const childrenHtml = isExpanded
      ? [
          ...node.subfolders.map((sf) => renderFolderBranch(sf, depth + 1)),
          ...node.links.filter(itemMatches).map((it) => renderLinkRow(it, depth + 1)),
        ].join('')
      : '';

    const emptyChildHint =
      isExpanded && !childrenHtml
        ? `<div data-ctx-type="inbox-folder" data-ctx-id="${esc(node.id)}" data-is-unsorted="${node.isUnsorted ? 'true' : 'false'}" data-drop-folder-id="${esc(node.id)}" style="padding-left:${(depth + 1) * 12 + 18}px" class="py-1 text-[10px] opacity-45 italic">${node.isUnsorted ? 'No unsorted tabs — stash tabs from Chrome or right-click to add' : 'Empty folder — right-click to add or drag links here'}</div>`
        : '';

    const folderIcon = node.isUnsorted ? '📥' : (isExpanded ? '📂' : '📁');
    const defaultTag = node.isUnsorted
      ? `<span class="text-[10px] opacity-50" title="Protected default folder for unfiled links">default</span>`
      : '';

    return `
      <div class="select-none">
        <div
          ${node.isUnsorted ? '' : `data-drag-type="inbox-folder" data-drag-id="${esc(node.id)}" data-drag-label="${esc(node.name)}"`}
          data-ctx-type="inbox-folder"
          data-ctx-id="${esc(node.id)}"
          data-is-unsorted="${node.isUnsorted ? 'true' : 'false'}"
          data-drop-folder-id="${esc(node.id)}"
          style="padding-left:${pad}px"
          class="group flex items-center gap-1 pr-1.5 py-1 rounded-md cursor-pointer transition-colors border ${isSelected ? 'bg-primary/15 border-primary/30 text-base-content' : 'border-transparent hover:bg-base-200/80'}"
          title="${node.isUnsorted ? 'Unsorted — Protected folder for unfiled links (cannot be deleted)' : `${esc(node.name)} — Right-click to add/rename/delete · Drag to move`}"
        >
          <button data-action="toggle-inbox-folder" data-folder-id="${esc(node.id)}" class="w-4 h-4 flex items-center justify-center opacity-70 hover:opacity-100 shrink-0 cursor-pointer" title="${isExpanded ? 'Collapse folder' : 'Expand folder'}">
            ${isExpanded ? '▾' : '▸'}
          </button>
          <span class="shrink-0 text-xs" data-action="toggle-inbox-folder" data-folder-id="${esc(node.id)}">${folderIcon}</span>
          <span class="text-xs font-semibold truncate flex-1" data-action="select-inbox-tree-folder" data-folder-id="${esc(node.id)}">${esc(node.name)}</span>
          ${defaultTag}
          <span class="badge badge-xs badge-ghost" title="${linkCount} stashed link(s)">${linkCount}</span>
        </div>
        <div>${childrenHtml}${emptyChildHint}</div>
      </div>`;
  };

  const branchesHtml = rootFolders.map((rf) => renderFolderBranch(rf, 0)).join('');
  if (!branchesHtml) {
    return `<div class="text-center py-8 text-xs opacity-60">No matching Inbox links or folders.</div>`;
  }

  return `
    <div id="inboxTreeRoot" class="card bg-base-100 border border-base-300 shadow-xs p-1.5 space-y-0.5 min-h-[120px]">
      ${branchesHtml}
    </div>`;
}

export function renderBookmarkTreeView(
  folders,
  items,
  { expandedIds, selectedFolderId, search = '', activeTag = null, bridgePort = 47821, semanticScores = null, bookmarkSuggestions = null }
) {
  const q = (search || '').trim().toLowerCase();
  const folderList = folders || [];
  const itemList = items || [];

  if (folderList.length === 0 && itemList.length === 0) {
    return `
      <div class="card bg-base-100 border border-base-300">
        <div class="card-body p-5 text-center items-center gap-1.5">
          <div class="text-xs font-semibold opacity-80">No Chrome Bookmarks synced yet</div>
          <p class="text-[11px] opacity-60">Connect the Chrome-Band extension to mirror Chrome's bookmark tree live, or create a category/link above.</p>
        </div>
      </div>`;
  }

  // Build folder hierarchy & attach items
  const nodeMap = new Map();
  for (const f of folderList) {
    nodeMap.set(f.id, {
      ...f,
      isRoot: !!(f.chrome_bookmark_id && PROTECTED_ROOT_CHROME_IDS.has(String(f.chrome_bookmark_id))),
      subfolders: [],
      bookmarks: [],
    });
  }

  const rootFolders = [];
  for (const node of nodeMap.values()) {
    if (node.parent_id && nodeMap.has(node.parent_id)) {
      nodeMap.get(node.parent_id).subfolders.push(node);
    } else {
      rootFolders.push(node);
    }
  }

  const looseBookmarks = [];
  for (const it of itemList) {
    if (activeTag && !(it.tags || []).some((t) => t.name === activeTag)) continue;
    if (it.folder_id && nodeMap.has(it.folder_id)) {
      nodeMap.get(it.folder_id).bookmarks.push(it);
    } else {
      looseBookmarks.push(it);
    }
  }

  const sortTree = (arr, isTopLevel = false) => {
    arr.sort((a, b) => {
      if (isTopLevel && (a.isRoot || b.isRoot)) {
        return (a.sort_order - b.sort_order) || alphaCompare(a.name, b.name);
      }
      return alphaCompare(a.name, b.name);
    });
    for (const f of arr) {
      f.bookmarks.sort((a, b) => alphaCompare(a.title, b.title) || alphaCompare(a.url, b.url));
      sortTree(f.subfolders, false);
    }
  };
  sortTree(rootFolders, true);
  looseBookmarks.sort((a, b) => alphaCompare(a.title, b.title) || alphaCompare(a.url, b.url));

  const itemMatches = (it) => {
    if (!q) return true;
    const kw =
      (it.title || '').toLowerCase().includes(q) ||
      (it.url || '').toLowerCase().includes(q) ||
      (it.domain || '').toLowerCase().includes(q) ||
      (it.note || '').toLowerCase().includes(q) ||
      (it.summary || '').toLowerCase().includes(q) ||
      (it.tags || []).some((t) => t.name.includes(q));
    return kw || (semanticScores ? semanticScores.has(it.id) : false);
  };

  const countFolderLinks = (node) => {
    let total = node.bookmarks.filter(itemMatches).length;
    for (const sf of node.subfolders) total += countFolderLinks(sf);
    return total;
  };

  const folderMatches = (node) => {
    if (!q && !activeTag) return true;
    if (q && (node.name || '').toLowerCase().includes(q) && !activeTag) return true;
    if (node.bookmarks.some(itemMatches)) return true;
    return node.subfolders.some(folderMatches);
  };

  const renderBookmarkRow = (it, depth) => {
    const pad = depth * 12 + 16;
    const tagBadges = (it.tags || [])
      .slice(0, 3)
      .map((t) => `<button data-action="filter-tag" data-tag="${esc(t.name)}" class="badge badge-xs badge-primary badge-soft cursor-pointer" title="Filter by #${esc(t.name)}">#${esc(t.name)}</button>`)
      .join('');
    const noteBadge = it.note
      ? `<span class="badge badge-xs badge-ghost" title="Note: ${esc(it.note)}">✎</span>`
      : '';
    const sumBadge = it.summary
      ? `<button data-action="open-reader" data-id="${esc(it.id)}" class="badge badge-xs badge-primary badge-soft cursor-pointer" title="Local AI Summary (click to read): ${esc(it.summary.slice(0, 220))}">✨</button>`
      : '';
    const semPct = q && semanticScores ? semanticScores.get(it.id) : null;
    const semBadge = semPct
      ? `<span class="badge badge-xs badge-primary badge-soft font-mono" title="Semantic match via local bge-small-en-v1.5 (${semPct}%)">✨ ${semPct}%</span>`
      : '';
    const sug = bookmarkSuggestions ? bookmarkSuggestions.get(it.id) : null;
    const sugHtml = sug
      ? `<div class="flex items-center gap-1 mt-1">
           <button data-action="apply-bookmark-folder-suggestion" data-id="${esc(it.id)}" data-folder-id="${esc(sug.folderId)}" class="badge badge-xs badge-primary badge-outline cursor-pointer hover:badge-primary gap-0.5" title="1-click: move bookmark into Chrome folder ${esc(sug.folderName)} (${sug.scorePct}% semantic match — syncs live to Chrome)">💡 → ${esc(sug.folderName)} (${sug.scorePct}%)</button>
           <button data-action="dismiss-suggestion" data-key="${esc(it.id)}" class="text-[10px] opacity-45 hover:opacity-100 cursor-pointer px-0.5" title="Dismiss folder suggestion">✕</button>
         </div>`
      : '';

    return `
      <div
        data-drag-type="bookmark"
        data-drag-id="${esc(it.id)}"
        data-drag-label="${esc(it.title)}"
        data-ctx-type="bookmark"
        data-ctx-id="${esc(it.id)}"
        data-bookmark-folder-id="${esc(it.folder_id || '')}"
        style="padding-left:${pad}px"
        class="group flex items-start gap-1.5 pr-1.5 py-1 rounded-md hover:bg-base-200/90 transition-colors border-2 border-transparent select-none"
        title="Click to open · Drag to reorder or move to folder · Right-click for options — ${esc(it.url)}"
      >
        <div class="shrink-0 pt-0.5 pointer-events-none">${renderFavicon(it.fav_icon_url, it.domain || it.url, bridgePort)}</div>
        <div class="min-w-0 flex-1">
          <div class="cursor-pointer" data-action="open-url" data-url="${esc(it.url)}">
            <div class="text-xs font-medium leading-tight truncate hover:text-primary">${esc(it.title)}</div>
            <div class="flex items-center flex-wrap gap-1 mt-0.5">
              <span class="text-[10px] opacity-55 truncate max-w-[165px]">${esc(it.domain || it.url)}</span>
              ${semBadge}
              ${sumBadge}
              ${noteBadge}
              ${tagBadges}
            </div>
          </div>
          ${sugHtml}
        </div>
        <div class="shrink-0 pt-0.5">${renderWatchStatusIcon(it.watch_status, it.id, it.snooze_until)}</div>
      </div>`;
  };

  const renderFolderBranch = (node, depth) => {
    if (!folderMatches(node)) return '';
    const pad = depth * 12 + 4;
    const isExpanded = q || activeTag ? true : expandedIds.has(node.id);
    const isSelected = selectedFolderId === node.id;
    const linkCount = countFolderLinks(node);

    const childrenHtml = isExpanded
      ? [
          ...node.subfolders.map((sf) => renderFolderBranch(sf, depth + 1)),
          ...node.bookmarks.filter(itemMatches).map((it) => renderBookmarkRow(it, depth + 1)),
        ].join('')
      : '';

    const emptyChildHint =
      isExpanded && !childrenHtml
        ? `<div data-ctx-type="folder" data-ctx-id="${esc(node.id)}" data-drop-folder-id="${esc(node.id)}" style="padding-left:${(depth + 1) * 12 + 18}px" class="py-1 text-[10px] opacity-45 italic">Empty folder — right-click to add or drag links here</div>`
        : '';

    return `
      <div class="select-none">
        <div
          ${node.isRoot ? '' : `data-drag-type="folder" data-drag-id="${esc(node.id)}" data-drag-label="${esc(node.name)}"`}
          data-ctx-type="folder"
          data-ctx-id="${esc(node.id)}"
          data-is-root="${node.isRoot ? 'true' : 'false'}"
          data-drop-folder-id="${esc(node.id)}"
          style="padding-left:${pad}px"
          class="group flex items-center gap-1 pr-1.5 py-1 rounded-md cursor-pointer transition-colors border ${isSelected ? 'bg-primary/15 border-primary/30 text-base-content' : 'border-transparent hover:bg-base-200/80'}"
          title="${node.isRoot ? `${esc(node.name)} — Right-click to add link or subfolder · Drop items here` : `${esc(node.name)} — Right-click to add/rename/delete · Drag to move`}"
        >
          <button data-action="toggle-tree-folder" data-folder-id="${esc(node.id)}" class="w-4 h-4 flex items-center justify-center opacity-70 hover:opacity-100 shrink-0 cursor-pointer" title="${isExpanded ? 'Collapse folder' : 'Expand folder'}">
            ${isExpanded ? '▾' : '▸'}
          </button>
          <span class="shrink-0 text-xs" data-action="toggle-tree-folder" data-folder-id="${esc(node.id)}">${isExpanded ? '📂' : '📁'}</span>
          <span class="text-xs font-semibold truncate flex-1" data-action="select-tree-folder" data-folder-id="${esc(node.id)}">${esc(node.name)}</span>
          <span class="badge badge-xs badge-ghost" title="${linkCount} bookmark(s)">${linkCount}</span>
        </div>
        <div>${childrenHtml}${emptyChildHint}</div>
      </div>`;
  };

  const branchesHtml = rootFolders.map((rf) => renderFolderBranch(rf, 0)).join('');
  const looseHtml = looseBookmarks.filter(itemMatches).map((it) => renderBookmarkRow(it, 0)).join('');

  if (!branchesHtml && !looseHtml) {
    return `<div class="text-center py-8 text-xs opacity-60">No matching bookmarks or folders.</div>`;
  }

  return `
    <div id="bookmarkTreeRoot" class="card bg-base-100 border border-base-300 shadow-xs p-1.5 space-y-0.5 min-h-[120px]">
      ${branchesHtml}
      ${looseHtml}
    </div>`;
}

function formatIntervalLabel(mins) {
  const m = Number(mins) || 60;
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.round(m / 60)}h`;
  if (m < 10080) return `${Math.round(m / 1440)}d`;
  return `${Math.round(m / 10080)}w`;
}

export function isScannerEntryBroken(e) {
  return !!e && (e.watch_status === 'error' || e.health_status === 'error');
}

export function renderScannerView(entries, { filter = 'all', search = '', bridgePort = 47821 } = {}) {
  const q = (search || '').trim().toLowerCase();
  const list = (entries || []).filter((e) => {
    if (filter === 'updated' && e.watch_status !== 'updated') return false;
    if (filter === 'snoozed' && e.watch_status !== 'snoozed' && !e.snooze_until) return false;
    if (filter === 'watching' && !e.enabled) return false;
    if (filter === 'error' && !isScannerEntryBroken(e)) return false;
    if (!q) return true;
    return (
      (e.title || '').toLowerCase().includes(q) ||
      (e.url || '').toLowerCase().includes(q) ||
      (e.domain || '').toLowerCase().includes(q) ||
      (e.css_selector || '').toLowerCase().includes(q) ||
      (e.health_detail || '').toLowerCase().includes(q)
    );
  });

  if (list.length === 0) {
    return `
      <div class="card bg-base-100 border border-base-300">
        <div class="card-body p-5 text-center items-center gap-1.5">
          <div class="text-xs font-semibold opacity-80">${entries.length === 0 ? 'Scanner & Snooze feed is empty' : 'No links match this filter'}</div>
          <p class="text-[11px] opacity-60">
            Right-click any link in <strong>Inbox</strong> or <strong>Marks</strong> to <strong>Add to Scanner…</strong> or <strong>⏰ Snooze…</strong>, or click the hollow <code>○</code> status dot.
          </p>
        </div>
      </div>`;
  }

  return list
    .map((e) => {
      const modeTag = e.css_selector
        ? 'CSS'
        : e.fetch_mode === 'chrome'
          ? 'Auth'
          : e.feed_url
            ? 'RSS'
            : 'Text';
      const cadenceBadge = e.enabled
        ? `<span class="badge badge-xs badge-ghost font-mono" title="Mode: ${modeTag}, Interval: ${formatIntervalLabel(e.interval_min)}">${modeTag} · ${formatIntervalLabel(e.interval_min)}</span>`
        : '';
      const snoozeBadge = e.snooze_until
        ? `<span class="badge badge-xs badge-warning badge-soft" title="Resurfaces ${esc(formatSnoozeTime(e.snooze_until))}">⏰ ${esc(formatSnoozeTime(e.snooze_until))}</span>`
        : '';
      const healthBadge =
        isScannerEntryBroken(e)
          ? `<span class="badge badge-xs badge-error badge-soft" title="${esc(e.link_health_detail || e.health_detail || 'Broken link')}">${esc(e.link_health_detail || e.health_detail || 'Error')}</span>`
          : e.health_detail
            ? `<span class="text-[10px] opacity-55 truncate max-w-[100px]" title="${esc(e.health_detail)}">${esc(e.health_detail)}</span>`
            : '';

      let cooldownTag = '';
      if (e.auto_open_chrome && e.last_auto_opened_at) {
        const remMin = Math.ceil(((e.cooldown_min || 60) * 60000 - (Date.now() - e.last_auto_opened_at)) / 60000);
        if (remMin > 0) {
          cooldownTag = `<span class="text-[10px] opacity-55 font-mono" title="Auto-open cooldown active (${remMin}m remaining)">⏳${remMin}m</span>`;
        }
      }

      const alerts = [
        e.sound_enabled ? `<span class="text-[11px]" title="Sound alert (${esc(e.sound_name)})">🔊</span>` : '',
        e.toast_enabled ? `<span class="text-[11px]" title="Windows Toast notification">🔔</span>` : '',
        e.auto_open_chrome ? `<span class="text-[11px]" title="Auto-open in Chrome (${e.cooldown_min}m cooldown)">🌐</span>` : '',
      ]
        .filter(Boolean)
        .join('');

      const diffPreview =
        e.watch_status === 'updated' && e.last_diff_new
          ? `<div data-action="open-diff" data-id="${esc(e.id)}" class="mt-1 px-2 py-1 rounded bg-success/10 border border-success/25 text-[11px] line-clamp-2 cursor-pointer hover:bg-success/15" title="Click to inspect full Before/After Diff"><span class="font-semibold text-success">+ </span>${esc(e.last_diff_new.split('\n')[0])}</div>`
          : '';

      return `
        <article class="card bg-base-100 border ${e.watch_status === 'updated' ? 'border-success/50' : e.watch_status === 'snoozed' ? 'border-warning/45' : isScannerEntryBroken(e) ? 'border-error/45' : 'border-base-300'} shadow-xs">
          <div class="p-2.5 flex flex-col gap-1">
            <div class="flex items-start gap-2">
              <div class="pt-0.5">${renderFavicon(e.fav_icon_url, e.domain || e.url, bridgePort)}</div>
              <div class="min-w-0 flex-1 cursor-pointer" data-action="${e.watch_status === 'updated' ? 'open-diff' : 'open-url'}" data-id="${esc(e.id)}" data-url="${esc(e.url)}" title="${e.watch_status === 'updated' ? 'Click to view Before/After Diff' : `Click to open in Chrome — ${esc(e.url)}`}">
                <div class="text-xs font-medium leading-snug truncate hover:text-primary">${esc(e.title)}</div>
                <div class="text-[10px] opacity-55 truncate">${esc(e.domain || e.url)}${e.last_checked_at ? ` · ${esc(formatRelativeTime(e.last_checked_at))}` : ''}</div>
              </div>
              <div class="flex items-center gap-0.5 shrink-0">
                ${renderWatchStatusIcon(e.watch_status, e.id, e.snooze_until)}
                <button data-action="open-snooze-modal" data-id="${esc(e.id)}" class="btn btn-ghost btn-xs btn-square h-5 w-5 min-h-0" title="Snooze / Resurface Later">⏰</button>
                <button data-action="scan-single-now" data-id="${esc(e.id)}" class="btn btn-ghost btn-xs btn-square h-5 w-5 min-h-0" title="Scan this URL right now">↻</button>
                <button data-action="open-watch-config" data-id="${esc(e.id)}" class="btn btn-ghost btn-xs btn-square h-5 w-5 min-h-0" title="Configure watch cadence, element selector &amp; alerts">⚙</button>
              </div>
            </div>
            ${diffPreview}
            <div class="flex items-center justify-between gap-1 pt-1 mt-0.5 border-t border-base-200">
              <div class="flex items-center flex-wrap gap-1 min-w-0">
                ${snoozeBadge}
                ${cadenceBadge}
                ${healthBadge}
                ${cooldownTag}
                ${alerts}
              </div>
              <div class="flex items-center gap-1 shrink-0">
                ${e.watch_status === 'updated' ? `<button data-action="mark-watch-seen" data-id="${esc(e.id)}" class="btn btn-ghost btn-xs h-5 min-h-0 px-1.5 text-success" title="Mark update as seen">✓ Seen</button>` : ''}
                <button data-action="open-reader" data-id="${esc(e.id)}" class="btn btn-ghost btn-xs h-5 min-h-0 px-1.5" title="Open Offline Cached Reader &amp; Snapshot Diff History">📖</button>
                <button data-action="open-live-preview" data-url="${esc(e.url)}" data-title="${esc(e.title)}" class="btn btn-ghost btn-xs h-5 min-h-0 px-1.5" title="Open lightweight Child WebView2 Live Preview window">🌐</button>
                <button data-action="open-url" data-url="${esc(e.url)}" class="btn btn-ghost btn-xs h-5 min-h-0 px-1.5" title="Open in Chrome">Open</button>
                ${e.enabled || e.watch_status === 'error' ? `<button data-action="remove-watch" data-id="${esc(e.id)}" class="btn btn-ghost btn-xs h-5 min-h-0 px-1 text-error/75 hover:text-error" title="Remove from Scanner">✕</button>` : ''}
              </div>
            </div>
          </div>
        </article>`;
    })
    .join('');
}

export function renderSessionsView(sessions, search, bridgePort = 47821) {
  const q = (search || '').trim().toLowerCase();
  const filtered = (sessions || []).filter((s) => {
    if (!q) return true;
    if ((s.name || '').toLowerCase().includes(q)) return true;
    return (s.tabs || []).some((t) => (t.title || '').toLowerCase().includes(q) || (t.url || '').toLowerCase().includes(q));
  });

  const saved = filtered.filter((s) => !s.isAutoRecovery);
  const recovery = filtered.filter((s) => s.isAutoRecovery);

  const renderGroup = (title, list, badgeClass, emptyMsg) => {
    if (list.length === 0) {
      return `
        <div class="space-y-1.5">
          <div class="text-[11px] font-semibold uppercase tracking-wider opacity-65 px-1">${esc(title)}</div>
          <div class="card bg-base-100 border border-base-300 p-3 text-xs opacity-60 text-center">${esc(emptyMsg)}</div>
        </div>`;
    }

    const cards = list
      .map((s) => {
        const hasLoadedTabs = Array.isArray(s.tabs);
        const previewTabs = hasLoadedTabs
          ? s.tabs
              .slice(0, 8)
              .map(
                (t) => `
                  <div class="flex items-center gap-1.5 py-0.5 text-[11px] cursor-pointer hover:text-primary" data-action="open-url" data-url="${esc(t.url)}" title="Click to open in Chrome — ${esc(t.url)}">
                    ${renderFavicon(t.fav_icon_url, t.url, bridgePort)}
                    <span class="truncate flex-1">${esc(t.title)}</span>
                    ${t.group_title ? `<span class="badge badge-xs badge-ghost">${esc(t.group_title)}</span>` : ''}
                  </div>`
              )
              .join('')
          : `<button data-action="load-session-tabs" data-id="${esc(s.id)}" class="btn btn-ghost btn-xs w-full justify-start text-[11px] opacity-75" title="Load and preview the ${s.tab_count} saved tab(s) in this session">Show ${s.tab_count} saved tab(s)…</button>`;
        const moreCount = hasLoadedTabs ? Math.max(0, s.tabs.length - 8) : 0;

        return `
          <details class="collapse collapse-arrow bg-base-100 border border-base-300 shadow-xs" ${hasLoadedTabs ? 'open' : ''}>
            <summary class="collapse-title py-2 px-3 min-h-0" data-action="load-session-tabs" data-id="${esc(s.id)}" title="Expand to view tabs or restore this session">
              <div class="flex items-center justify-between gap-2 pr-4">
                <div class="min-w-0">
                  <div class="text-xs font-semibold truncate">${esc(s.name)}</div>
                  <div class="text-[10px] opacity-60">${s.tab_count} tabs · ${s.window_count} win · ${esc(formatRelativeTime(s.created_at))}</div>
                </div>
                <span class="badge badge-xs ${badgeClass} shrink-0">${s.isAutoRecovery ? 'Auto' : 'Saved'}</span>
              </div>
            </summary>
            <div class="collapse-content px-3 pb-2.5 space-y-2">
              <div class="flex flex-wrap gap-1.5 pt-1">
                <button data-action="restore-session" data-id="${esc(s.id)}" class="btn btn-primary btn-xs" title="Reopen all windows, tabs, and Chrome Tab Groups from this session">Restore in Chrome</button>
                <button data-action="rename-session" data-id="${esc(s.id)}" class="btn btn-ghost btn-xs" title="${s.isAutoRecovery ? 'Promote this auto-snapshot to a permanent Saved Session' : 'Rename this saved session'}">${s.isAutoRecovery ? 'Keep as Saved' : 'Rename'}</button>
                <button data-action="delete-session" data-id="${esc(s.id)}" class="btn btn-ghost btn-xs text-error/80" title="Delete this session permanently">Delete</button>
              </div>
              <div class="border-t border-base-200 pt-1.5 space-y-0.5">
                ${previewTabs}
                ${moreCount > 0 ? `<div class="text-[10px] opacity-55 pl-5">+ ${moreCount} more tabs</div>` : ''}
              </div>
            </div>
          </details>`;
      })
      .join('');

    return `
      <div class="space-y-1.5">
        <div class="text-[11px] font-semibold uppercase tracking-wider opacity-65 px-1">${esc(title)} (${list.length})</div>
        <div class="space-y-1.5">${cards}</div>
      </div>`;
  };

  return `
    <div class="space-y-4">
      ${renderGroup('Saved Sessions', saved, 'badge-primary', 'No saved sessions yet. Save a window from Live Tabs or the Chrome extension.')}
      ${renderGroup('Crash Recovery (Rolling Auto-Snapshots)', recovery, 'badge-info', 'Automatic snapshots appear here every 5 minutes while Chrome is connected.')}
    </div>`;
}
