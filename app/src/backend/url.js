// URL canonicalization (used for Tab Inbox deduplication and similarity hints),
// launch policy classification, private-host detection, and archival eligibility helpers.

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'gbraid',
  'wbraid',
  'dclid',
  'msclkid',
  'yclid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'vero_conv',
  'vero_id',
  '_hsenc',
  '_hsmi',
  'hsctatracking',
  'mkt_tok',
]);

function isShareIdTrackingHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return (
    h === 'youtube.com' ||
    h.endsWith('.youtube.com') ||
    h === 'youtu.be' ||
    h === 'open.spotify.com'
  );
}

// Canonicalizes URLs for Tab Inbox deduplication and similarity checks.
// Preserves trailing slashes and relative value order for repeated query parameter keys.
export function canonicalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase();

    if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) {
      u.port = '';
    }

    const stripSi = isShareIdTrackingHost(u.hostname);
    // Strip tracking params; sort stably by key name only so repeated-key order (?x=1&x=2 vs ?x=2&x=1) is preserved.
    const kept = [];
    let idx = 0;
    for (const [k, v] of u.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower) || (stripSi && lower === 'si')) continue;
      kept.push([k, v, idx++]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || (a[2] - b[2]));
    u.search = '';
    for (const [k, v] of kept) {
      u.searchParams.append(k, v);
    }

    if (u.hash === '#') {
      u.hash = '';
    }

    return u.toString().replace(/#$/, '');
  } catch {
    return trimmed;
  }
}

export function extractDomain(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol === 'chrome:' || u.protocol === 'chrome-extension:' || u.protocol === 'edge:') {
      return `${u.protocol}//${u.hostname}`;
    }
    return u.hostname.toLowerCase().replace(/^www\./, '') || u.protocol.replace(/:$/, '');
  } catch {
    return '';
  }
}

// Archival eligibility: valid parseable URL, excluding empty/newtab placeholders.
// Separate from OS launch policy (see classifyLaunchUrl).
export function isStorableUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower === 'about:blank' ||
    lower === 'about:newtab' ||
    lower === 'chrome://newtab/' ||
    lower === 'chrome://newtab' ||
    lower === 'edge://newtab/' ||
    lower === 'edge://newtab'
  ) {
    return false;
  }
  try {
    const u = new URL(trimmed);
    return !!u.protocol;
  } catch {
    return false;
  }
}

// Launch policy enforced at every shell/browser open boundary (R13).
// Defaults automated OS shell opening strictly to HTTP(S).
export function classifyLaunchUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { ok: false, kind: 'unsupported', canShellOpen: false, canChromeOpen: false, reason: 'Empty URL' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, kind: 'unsupported', canShellOpen: false, canChromeOpen: false, reason: 'Empty URL' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, kind: 'malformed', canShellOpen: false, canChromeOpen: false, reason: 'Malformed URL' };
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto === 'http:' || proto === 'https:') {
    if (!parsed.hostname) {
      return { ok: false, kind: 'malformed', canShellOpen: false, canChromeOpen: false, reason: 'Missing hostname' };
    }
    return {
      ok: true,
      kind: 'http',
      canShellOpen: true,
      canChromeOpen: true,
      url: parsed.toString(),
    };
  }

  if (proto === 'chrome:' || proto === 'chrome-extension:' || proto === 'edge:') {
    return {
      ok: true,
      kind: 'browser-internal',
      canShellOpen: false,
      canChromeOpen: true,
      url: trimmed,
      reason: 'Chrome-internal URLs can only be opened when the Chrome extension is connected',
    };
  }

  return {
    ok: false,
    kind: 'unsupported',
    canShellOpen: false,
    canChromeOpen: false,
    reason: `Blocked unsupported URL scheme for automated launch (${proto})`,
  };
}

// Detect private/internal/local hostnames & RFC1918/loopback IPs (R12).
export function isPrivateHostname(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.corp') ||
    host.endsWith('.intranet') ||
    host.endsWith('.localdomain')
  ) {
    return true;
  }
  // Single-label internal hostnames (e.g. "router", "nas", "jira")
  if (!host.includes('.') && !host.includes(':')) return true;

  // IPv6 loopback / link-local / ULA
  if (host.includes(':')) {
    if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
      return true;
    }
  }

  // IPv4 private / loopback / link-local / CGNAT
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  return false;
}
