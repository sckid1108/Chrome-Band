// Portable disk-cached favicon fetcher for Chrome-Band (txiki.js).
// Privacy-first (R12): never sends private/internal hostnames to external services,
// respects offline_no_background_network, and keeps Google lookup strictly opt-in.
// Enforces streaming byte limits and full-read abort timeouts (R09).

import { isPrivateHostname } from './url.js';

const inflight = new Map();
const negativeCache = new Map(); // domain -> expiresAt ms (avoid hammering dead domains)
const NEGATIVE_TTL_MS = 10 * 60 * 1000;
const MAX_ICON_BYTES = 256 * 1024;
const FETCH_TIMEOUT_MS = 4500;

function sanitizeDomain(domain) {
  const clean = String(domain || '').trim().toLowerCase().replace(/^www\./, '');
  if (!clean || clean.includes('..') || clean.includes('/') || clean.includes('\\')) return '';
  if (!/^[a-z0-9.-]+$/.test(clean)) return '';
  return clean;
}

async function readResponseBytesBounded(res, maxBytes) {
  const clHeader = res.headers?.get?.('content-length');
  if (clHeader) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      try { await res.body?.cancel?.(); } catch {}
      return null;
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) return null;
  return buf;
}

export class FaviconCache {
  constructor(dataDir, { db = null } = {}) {
    this.db = db;
    this.dir = `${String(dataDir).replace(/\\/g, '/').replace(/\/$/, '')}/favicons`;
    this.readyPromise =
      typeof tjs !== 'undefined' && typeof tjs.makeDir === 'function'
        ? tjs.makeDir(this.dir, { recursive: true }).catch(() => {})
        : Promise.resolve();
  }

  isOfflineMode() {
    return this.db?.getSetting?.('offline_no_background_network', 'false') === 'true';
  }

  allowThirdPartyLookup() {
    return this.db?.getSetting?.('third_party_favicon_lookup', 'false') === 'true';
  }

  async getIconResponse(rawDomain) {
    const domain = sanitizeDomain(rawDomain);
    if (!domain) {
      return new Response(null, { status: 404 });
    }

    await this.readyPromise;
    const filePath = `${this.dir}/${domain}.png`;

    // 1. Fast local disk cache hit
    try {
      if (typeof tjs !== 'undefined' && typeof tjs.readFile === 'function') {
        const bytes = await tjs.readFile(filePath);
        if (bytes && bytes.byteLength > 0) {
          return new Response(bytes, {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Cache-Control': 'public, max-age=604800',
              'Access-Control-Allow-Origin': '*',
            },
          });
        }
      }
    } catch {
      // Cache miss
    }

    // 2. Privacy & Offline gates (R12): zero external requests in offline mode or for private hostnames!
    if (this.isOfflineMode() || isPrivateHostname(domain)) {
      return new Response(null, { status: 404 });
    }

    // 3. Skip recently failed domains
    const negUntil = negativeCache.get(domain);
    if (negUntil && Date.now() < negUntil) {
      return new Response(null, { status: 404 });
    }

    // 4. Deduplicate concurrent fetches for the same domain
    let promise = inflight.get(domain);
    if (!promise) {
      promise = this._fetchAndCache(domain, filePath).finally(() => {
        inflight.delete(domain);
      });
      inflight.set(domain, promise);
    }

    const result = await promise;
    if (!result) {
      negativeCache.set(domain, Date.now() + NEGATIVE_TTL_MS);
      return new Response(null, { status: 404 });
    }

    return new Response(result.bytes, {
      status: 200,
      headers: {
        'Content-Type': result.contentType || 'image/png',
        'Cache-Control': 'public, max-age=604800',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  async _fetchAndCache(domain, filePath) {
    // Direct origin icon only by default; Google favicon lookup requires explicit user opt-in (R12).
    const candidates = [`https://${domain}/favicon.ico`];
    if (this.allowThirdPartyLookup()) {
      candidates.push(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32`);
    }

    for (const targetUrl of candidates) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(targetUrl, { signal: controller.signal });
        if (!res.ok) continue;

        const ct = (res.headers.get('content-type') || 'image/png').split(';')[0].trim();
        if (!ct.startsWith('image/') && ct !== 'application/octet-stream') continue;

        // Abort timer remains active through full bounded body read (R09)
        const buf = await readResponseBytesBounded(res, MAX_ICON_BYTES);
        if (!buf || buf.byteLength < 16) continue;

        if (typeof tjs !== 'undefined' && typeof tjs.writeFile === 'function') {
          await tjs.writeFile(filePath, buf).catch(() => {});
        }
        return { bytes: buf, contentType: ct.startsWith('image/') ? ct : 'image/png' };
      } catch {
        // Try next candidate
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }
}
