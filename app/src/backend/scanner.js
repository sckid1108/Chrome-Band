// Chrome-Band URL Update Scanner & Link-Health Auditor (txiki.js backend)
// 3-tier fetch pipeline: RSS/Atom auto-discovery -> Readability text extraction ->
// CSS selector / Chrome-extension auth fallback, plus trigger conditions & line diffing.

import { extractDomain, isStorableUrl, classifyLaunchUrl, isPrivateHostname } from './url.js';

const MAX_FETCH_BODY_BYTES = 2 * 1024 * 1024; // 2 MB cap per page fetch (R09)
const SCAN_QUEUE_CONCURRENCY = 4;

export function buildWatchConfigKey(entry, sourceType = '') {
  const ignorePattern = entry?.condition_type === 'ignore' ? String(entry?.condition_value || '') : '';
  return JSON.stringify([
    String(entry?.url || ''),
    Number(entry?.url_revision || 1),
    String(entry?.fetch_mode || 'auto'),
    String(entry?.feed_url || ''),
    String(entry?.css_selector || ''),
    ignorePattern,
    String(sourceType || ''),
  ]);
}

export function isWithinQuietHours(startHHMM, endHHMM, nowDate = new Date()) {
  const parseMin = (s) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  };
  const start = parseMin(startHHMM);
  const end = parseMin(endHHMM);
  if (start == null || end == null || start === end) return false;
  const cur = nowDate.getHours() * 60 + nowDate.getMinutes();
  // Overnight quiet window (e.g. 22:00 -> 08:00)
  if (start > end) {
    return cur >= start || cur < end;
  }
  // Same-day quiet window (e.g. 13:00 -> 15:00)
  return cur >= start && cur < end;
}

function fnv1aHash(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n) || 32))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16) || 32));
}

export function discoverFeedUrl(html, baseUrl) {
  const linkTags = html.match(/<link\b[^>]*>/gi) || [];
  for (const tag of linkTags) {
    const rel = /\brel\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1]?.toLowerCase() || '';
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1]?.toLowerCase() || '';
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] || '';
    if (rel === 'alternate' && (type.includes('rss') || type.includes('atom')) && href) {
      try {
        return new URL(href, baseUrl).toString();
      } catch {
        // ignore invalid href
      }
    }
  }
  return '';
}

export function extractFeedText(xml) {
  const entries = [];
  const itemMatches = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) || [];
  for (const block of itemMatches.slice(0, 12)) {
    const title = decodeHtmlEntities(
      (/<title\b[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i.exec(block)?.[1] || '').replace(/<[^>]+>/g, '')
    ).replace(/\s+/g, ' ').trim();
    const date = (/<(?:pubDate|updated|published)\b[^>]*>([\s\S]*?)<\/(?:pubDate|updated|published)>/i.exec(block)?.[1] || '')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (title) {
      entries.push(date ? `${title} (${date.slice(0, 16)})` : title);
    }
  }
  return entries.join('\n');
}

function stripHtmlBlocks(html) {
  let out = String(html || '');
  // Remove doctypes, XML processing instructions, and HTML comments
  out = out
    .replace(/<!DOCTYPE[^>]*>/gi, ' ')
    .replace(/<\?[\s\S]*?\?>/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');

  // Multi-pass removal handles nested <svg>, <nav>, <template>, etc.
  const dropTags = 'script|style|noscript|svg|iframe|template|head|object|embed|canvas|select|nav|footer|aside|dialog|menu';
  const blockRe = new RegExp(`<(${dropTags})\\b(?:[^>"']|"[^"]*"|'[^']*')*>[\\s\\S]*?<\\/\\1\\s*>`, 'gi');
  for (let pass = 0; pass < 4; pass++) {
    const next = out.replace(blockRe, ' ');
    if (next === out) break;
    out = next;
  }
  // Drop any unclosed trailing script/style/template tags
  out = out.replace(/<(script|style|noscript|svg|template)\b[\s\S]*$/gi, ' ');
  return out;
}

function stripTagsQuoteAware(str) {
  return String(str || '')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|blockquote|dt|dd|figcaption|pre|article|header)>/gi, '\n')
    .replace(/<(?:br|hr)\b(?:[^>"']|"[^"]*"|'[^']*')*\/?>/gi, '\n')
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' ')
    // Fallback for any malformed/unclosed angle bracket tag remnants
    .replace(/<\/?[a-z][a-z0-9:-]*(?:\s+[^<>]*)?>?/gi, (m) => (m.endsWith('>') ? ' ' : m));
}

function isLikelyCodeOrMarkupNoise(line) {
  if (!line || line.length < 2) return true;
  if (/^\d+\s+(?:sec|second|min|minute|hr|hour|day)s?\s+ago$/i.test(line)) return true;
  // Raw HTML remnants or JSON/JS/CSS blobs
  if (/^<!DOCTYPE|^<\/?[a-z][a-z0-9-]*[\s>]/i.test(line)) return true;
  if (/^(?:window\.|document\.|var |let |const |function\s*\(|@media|@keyframes|@import|\/\*|\*\/)/.test(line)) return true;
  if ((line.startsWith('{') && line.endsWith('}')) || (line.startsWith('[') && line.endsWith(']'))) return true;
  // Dense JSON-like key/value soup (e.g. hydration payloads)
  const jsonPairs = (line.match(/"[^"]{1,40}"\s*:/g) || []).length;
  if (jsonPairs >= 3) return true;
  // Dense CSS selector/rule lines
  if (/^[.#a-z0-9_\-\s,>+~:()[\]="']+\{[^}]*\}$/i.test(line)) return true;
  return false;
}

function extractPageMeta(html) {
  const raw = String(html || '');
  const titleM = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const title = titleM ? decodeHtmlEntities(titleM[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim() : '';
  const descM =
    /<meta\b[^>]*\b(?:name|property)\s*=\s*["'](?:description|og:description)["'][^>]*\bcontent\s*=\s*["']([^"']+)["']/i.exec(raw) ||
    /<meta\b[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\b(?:name|property)\s*=\s*["'](?:description|og:description)["']/i.exec(raw);
  const description = descM ? decodeHtmlEntities(descM[1]).replace(/\s+/g, ' ').trim() : '';
  return { title, description };
}

export function looksLikeRawHtml(text) {
  const s = String(text || '');
  if (s.length < 20) return false;
  return /<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<script[\s>]|<style[\s>]|<div\s+class=|<meta\s+/i.test(s);
}

export function extractReadableText(html) {
  const rawHtml = String(html || '');
  const meta = extractPageMeta(rawHtml);

  let body = stripHtmlBlocks(rawHtml);

  // Prefer <article> or <main> if it contains substantial readable text
  const mainMatch = /<(?:article|main)\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/(?:article|main)\s*>/i.exec(body);
  if (mainMatch && stripTagsQuoteAware(mainMatch[1]).replace(/\s+/g, ' ').trim().length > 200) {
    body = mainMatch[1];
  } else {
    const bodyMatch = /<body\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/body\s*>/i.exec(body);
    if (bodyMatch) body = bodyMatch[1];
  }

  let text = decodeHtmlEntities(stripTagsQuoteAware(body));

  // Second pass if HTML entities decoded into escaped HTML tags (e.g. &lt;div&gt;...&lt;/div&gt; in feeds/SPAs)
  if (/<\/?[a-z][a-z0-9-]*[\s>]/i.test(text)) {
    text = decodeHtmlEntities(stripTagsQuoteAware(stripHtmlBlocks(text)));
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => !isLikelyCodeOrMarkupNoise(l));

  // Deduplicate consecutive identical lines and cap length
  const compact = [];
  for (const l of lines) {
    if (compact[compact.length - 1] !== l) compact.push(l);
    if (compact.length >= 250) break;
  }

  let result = compact.join('\n\n').slice(0, 16000).trim();

  // If the page is a JS-rendered shell with almost no static HTML text, fall back to metadata
  if (result.length < 40 && (meta.title || meta.description)) {
    result = [meta.title, meta.description].filter(Boolean).join('\n\n');
  }
  return result;
}

// Lightweight backend CSS selector extractor for common #id / .class / tag.class patterns
// (complex selectors can use the Chrome Extension DOM evaluator).
export function extractBySimpleSelector(html, selector) {
  const cleanSel = String(selector || '').trim();
  if (!cleanSel) return '';
  const cleanedHtml = String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  // H08 (Review v5): Only a lone #id / .class / tag / tag.class is safe without a real DOM;
  // chained or complex selectors must use Chrome/Offscreen DOMParser and never match an unrelated tag!
  if (!/^(?:#[\w-]+|[a-z][a-z0-9-]*(?:\.[\w-]+)?|\.[\w-]+)$/i.test(cleanSel)) return '';

  // Take the right-most simple token (e.g. `#price-box` or `span.sale-price`)
  const parts = cleanSel.split(/\s+/).filter(Boolean);
  const target = parts[parts.length - 1];

  let re = null;
  if (target.startsWith('#')) {
    const idVal = target.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`<([a-z0-9-]+)\\b[^>]*\\bid\\s*=\\s*["']${idVal}["'][^>]*>([\\s\\S]*?)<\\/\\1>`, 'i');
  } else if (target.includes('.')) {
    const [tagPart, clsPart] = target.split('.');
    const tagRe = tagPart ? tagPart.replace(/[^a-z0-9-]/gi, '') : '[a-z0-9-]+';
    const clsVal = clsPart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`<(${tagRe})\\b[^>]*\\bclass\\s*=\\s*["'][^"']*\\b${clsVal}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/\\1>`, 'i');
  } else if (/^[a-z0-9-]+$/i.test(target)) {
    re = new RegExp(`<(${target})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`, 'i');
  }

  if (!re) return '';
  const m = re.exec(cleanedHtml);
  if (!m) return '';
  return decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function applyIgnoreRegex(text, pattern) {
  if (!pattern) return text;
  try {
    const re = new RegExp(pattern, 'i');
    return text
      .split('\n')
      .filter((line) => !re.test(line))
      .join('\n');
  } catch {
    return text;
  }
}

export function computeLineDiff(oldText, newText) {
  const oldLines = String(oldText || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const newLines = String(newText || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const oldSet = new Set(oldLines);
  const newSet = new Set(newLines);

  const removed = oldLines.filter((l) => !newSet.has(l)).slice(0, 10);
  const added = newLines.filter((l) => !oldSet.has(l)).slice(0, 10);

  return {
    changed: removed.length > 0 || added.length > 0,
    diffOld: removed.join('\n').slice(0, 1200),
    diffNew: added.join('\n').slice(0, 1200),
  };
}

export function evaluateTriggerCondition(conditionType, conditionValue, diff, newText) {
  if (!diff.changed) return false;
  const val = String(conditionValue || '').trim();

  if (conditionType === 'contains') {
    if (!val) return true;
    return String(newText || '').toLowerCase().includes(val.toLowerCase());
  }

  if (conditionType === 'below') {
    const threshold = parseFloat(val.replace(/[^0-9.-]/g, ''));
    if (Number.isNaN(threshold)) return true;
    // Extract first numeric price/number from changed/new text
    const src = diff.diffNew || newText || '';
    const numMatch = src.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    if (!numMatch) return false;
    return parseFloat(numMatch[0]) < threshold;
  }

  // 'any' or 'ignore' (ignore regex was already applied before diffing)
  return true;
}

export async function readTextBounded(res, maxBytes = MAX_FETCH_BODY_BYTES) {
  const clHeader = res.headers?.get?.('content-length');
  if (clHeader) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      try { await res.body?.cancel?.(); } catch {}
      throw new Error(`Response exceeded ${Math.round(maxBytes / 1024)} KB limit`);
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let total = 0;
    let out = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response exceeded ${Math.round(maxBytes / 1024)} KB limit`);
        }
        out += decoder.decode(value, { stream: true });
      }
      out += decoder.decode();
      return out;
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }

  // M05: Non-streaming fallback measures exact UTF-8 bytes (not UTF-16 code units!)
  const text = await res.text();
  const byteLen = new TextEncoder().encode(text).byteLength;
  if (byteLen > maxBytes) {
    throw new Error(`Response exceeded ${Math.round(maxBytes / 1024)} KB limit`);
  }
  return text;
}

// Keeps AbortController deadline active through full body consumption (R09)
// and propagates optional external cancellation signal (v4 H02).
async function fetchTextWithLimits(
  url,
  opts = {},
  { timeoutMs = 10000, maxBytes = MAX_FETCH_BODY_BYTES, readBody = true, signal = null } = {}
) {
  if (signal?.aborted) {
    const abortErr = new Error('Cancelled');
    abortErr.name = 'AbortError';
    abortErr._offlineAborted = signal.reason === 'offline-policy';
    throw abortErr;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort(signal.reason || 'cancelled');
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const res = await fetch(url, {
      ...opts,
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7',
        ...(opts.headers || {}),
      },
    });
    const status = res.status;
    const statusText = res.statusText || '';
    const ok = res.ok;
    const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();
    let text = '';
    if (readBody && ok) {
      if (signal?.aborted) {
        const abortErr = new Error('Cancelled');
        abortErr.name = 'AbortError';
        abortErr._offlineAborted = signal.reason === 'offline-policy';
        throw abortErr;
      }
      text = await readTextBounded(res, maxBytes);
    } else if (!readBody) {
      try { await res.body?.cancel?.(); } catch {}
    }
    return { ok, status, statusText, contentType, text };
  } catch (err) {
    if (signal?.aborted && signal.reason === 'offline-policy' && err && typeof err === 'object') {
      err._offlineAborted = true;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) {
      try { signal.removeEventListener('abort', onExternalAbort); } catch {}
    }
  }
}

export class UrlScanner {
  constructor({ db, bridge, app, onDataChange }) {
    this.db = db;
    this.bridge = bridge;
    this.app = app;
    this.onDataChange = onDataChange || (() => {});
    this.watchTimer = null;
    this.healthTimer = null;
    this.snoozeTimer = null;
    this.sweepTimer = null;
    this.maintenanceTimer = null;
    this.scanning = false;
    this.inFlightItems = new Set();
    this.bgAbortControllers = new Set();
  }

  isOfflineMode() {
    return this.db?.getSetting?.('offline_no_background_network', 'false') === 'true';
  }

  // v4 H02: Cancel all in-flight background fetches immediately when offline mode is enabled or stopping.
  abortBackgroundWork() {
    for (const ctrl of [...this.bgAbortControllers]) {
      ctrl._offlineAborted = true;
      try { ctrl.abort('offline-policy'); } catch {}
    }
    this.bgAbortControllers.clear();
  }

  _createBackgroundSignal(background) {
    if (!background) {
      return { controller: null, signal: null, cleanup: () => {} };
    }
    const controller = new AbortController();
    this.bgAbortControllers.add(controller);
    return {
      controller,
      signal: controller.signal,
      cleanup: () => {
        this.bgAbortControllers.delete(controller);
      },
    };
  }

  getMetrics(nowMs = Date.now()) {
    const backlog = this.db.getWatchBacklogStats(nowMs);
    return {
      ...backlog,
      activeScans: this.inFlightItems.size,
      scanning: this.scanning,
    };
  }

  isAlertsSilenced(nowDate = new Date()) {
    if (this.db.getSetting('scanner_muted', 'false') === 'true') return true;
    if (this.db.getSetting('quiet_hours_enabled', 'false') === 'true') {
      const start = this.db.getSetting('quiet_hours_start', '22:00');
      const end = this.db.getSetting('quiet_hours_end', '08:00');
      if (isWithinQuietHours(start, end, nowDate)) return true;
    }
    return false;
  }

  start() {
    if (this.watchTimer) return;
    // Check due watches every 60s (respects offline_no_background_network — R12)
    this.watchTimer = setInterval(() => {
      if (!this.isOfflineMode()) {
        this.scanDueWatches().catch(() => {});
      }
    }, 60 * 1000);

    // Check due Snooze reminders every 30s
    this.snoozeTimer = setInterval(() => {
      this.processDueSnoozes().catch(() => {});
    }, 30 * 1000);

    // Gentle background link-health check every 15 minutes ONLY when explicitly opted in & online (R12)
    this.healthTimer = setInterval(() => {
      if (!this.isOfflineMode() && this.db.getSetting('background_health_audit', 'false') === 'true') {
        this.runHealthAuditBatch(3, { background: true }).catch(() => {});
      }
    }, 15 * 60 * 1000);

    // Auto-Sweep stale Chrome tabs every 5 minutes (only if enabled in Settings)
    this.sweepTimer = setInterval(() => {
      if (this.db.getSetting('sweep_enabled', 'false') === 'true') {
        this.runAutoSweepNow().catch(() => {});
      }
    }, 5 * 60 * 1000);

    // Periodic lightweight SQLite WAL checkpoint + incremental vacuum every 6 hours
    this.maintenanceTimer = setInterval(() => {
      this.db.runLightMaintenance();
    }, 6 * 3600 * 1000);
  }

  stop() {
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
    if (this.snoozeTimer) {
      clearInterval(this.snoozeTimer);
      this.snoozeTimer = null;
    }
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    this.abortBackgroundWork();
  }

  async scanItem(itemId, { background = false } = {}) {
    if (background && this.isOfflineMode()) {
      return { itemId, skipped: true, skippedOffline: true };
    }
    if (this.inFlightItems.has(itemId)) {
      return { itemId, skipped: true, reason: 'Already scanning' };
    }
    this.inFlightItems.add(itemId);
    try {
      return await this._scanItemInternal(itemId, { background });
    } finally {
      this.inFlightItems.delete(itemId);
    }
  }

  async _scanItemInternal(itemId, { background = false } = {}) {
    if (background && this.isOfflineMode()) {
      return { itemId, skipped: true, skippedOffline: true };
    }
    const entry = this.db.getWatchEntry(itemId);
    if (!entry) throw new Error('Item not found');
    const startUrlRev = Number(entry.url_revision || 1);
    const url = entry.url;
    const completionGuard = {
      expectedUrlRevision: startUrlRev,
      expectedUrl: url,
      expectedWatchEnabled: entry.enabled ? true : null,
    };
    if (!/^https?:\/\//i.test(url)) {
      this.db.recordWatchCheck(itemId, { httpStatus: 0, healthDetail: 'Non-HTTP URL skipped', ...completionGuard });
      return { itemId, skipped: true };
    }

    let extractedText = '';
    let sourceType = 'html';
    let httpStatus = 200;
    let healthDetail = '200 OK';
    let discoveredFeed = entry.feed_url || null;
    const hasSelector = !!(entry.css_selector && String(entry.css_selector).trim());
    const { controller: bgCtrl, signal: bgSignal, cleanup: cleanupBg } = this._createBackgroundSignal(background);

    try {
      // Mode 1: Chrome Extension session/DOM fetch (auth-walled or complex CSS selector)
      if (
        (entry.fetch_mode === 'chrome' || (entry.fetch_mode === 'selector' && hasSelector)) &&
        this.bridge?.isConnected()
      ) {
        if (background && this.isOfflineMode()) {
          return { itemId, skipped: true, skippedOffline: true };
        }
        try {
          const extRes = await this.bridge.callExtension('scanner.fetchPage', {
            url,
            cssSelector: entry.css_selector || '',
            useOpenTab: true,
            timeoutMs: 10000,
          }, 12000);
          if (extRes?.ok && extRes.text && (!hasSelector || extRes.selectorMatched !== false)) {
            extractedText = extRes.text;
            httpStatus = extRes.status || 200;
            sourceType = hasSelector ? `selector-${extRes.via || 'chrome'}` : `chrome-${extRes.via || 'fetch'}`;
            healthDetail =
              extRes.via === 'open-tab'
                ? '200 OK (Chrome Tab)'
                : extRes.via === 'offscreen-dom'
                  ? '200 OK (Offscreen DOM)'
                  : '200 OK (Chrome Session)';
          } else if (
            hasSelector &&
            extRes?.selectorMatched === false &&
            (extRes?.via === 'open-tab' || extRes?.via === 'offscreen-dom')
          ) {
            // H07 + M01: Selector explicitly failed to match in live DOM — do NOT fall back to full page text,
            // and guard write against stale URL/watch revision!
            const msg = `Selector not found: ${entry.css_selector}`;
            const wRes = this.db.recordWatchCheck(itemId, { httpStatus: extRes.status || 200, healthDetail: msg, ...completionGuard });
            if (!wRes?.committed) return { itemId, skipped: true, staleUrlRevision: true };
            this.onDataChange('scanner');
            return { itemId, error: msg, selectorMissing: true };
          }
        } catch {
          // Fall back to direct backend fetch below if extension fetch unavailable
        }
      }

      // Mode 2: Direct backend fetch (RSS/Atom auto-discovery or HTML Readability/Selector)
      if (!extractedText) {
        const isExplicitFeedMode = entry.fetch_mode === 'rss' || entry.fetch_mode === 'feed';
        if ((entry.fetch_mode === 'auto' || isExplicitFeedMode) && entry.feed_url) {
          if (background && this.isOfflineMode()) {
            return { itemId, skipped: true, skippedOffline: true };
          }
          const fRes = await fetchTextWithLimits(entry.feed_url, {}, { timeoutMs: 10000, signal: bgSignal });
          if (fRes.ok) {
            const feedTxt = extractFeedText(fRes.text);
            if (feedTxt) {
              extractedText = feedTxt;
              sourceType = 'rss';
              httpStatus = fRes.status;
              healthDetail = `${fRes.status} OK (RSS)`;
            }
          } else if (isExplicitFeedMode) {
            httpStatus = fRes.status;
            healthDetail = `HTTP ${fRes.status} ${fRes.statusText || 'Error'}`.trim();
            const wRes = this.db.recordWatchCheck(itemId, {
              httpStatus,
              healthDetail,
              nextWatchStatus: 'error',
              ...completionGuard,
            });
            if (!wRes?.committed) return { itemId, skipped: true, staleUrlRevision: true };
            this.onDataChange('scanner');
            return { itemId, error: healthDetail, httpStatus };
          }
        }

        if (!extractedText) {
          if (background && this.isOfflineMode()) {
            return { itemId, skipped: true, skippedOffline: true };
          }
          const res = await fetchTextWithLimits(url, {}, { timeoutMs: 10000, signal: bgSignal });
          httpStatus = res.status;
          if (!res.ok) {
            healthDetail = `HTTP ${res.status} ${res.statusText || 'Error'}`.trim();
            const wRes = this.db.recordWatchCheck(itemId, {
              httpStatus,
              healthDetail,
              nextWatchStatus: 'error',
              ...completionGuard,
            });
            if (!wRes?.committed) return { itemId, skipped: true, staleUrlRevision: true };
            this.onDataChange('scanner');
            return { itemId, error: healthDetail, httpStatus };
          }

          const rawText = res.text;
          const ct = res.contentType;

          if (ct.includes('xml') || ct.includes('rss') || ct.includes('atom')) {
            extractedText = extractFeedText(rawText) || extractReadableText(rawText);
            sourceType = 'rss';
            healthDetail = `${res.status} OK (Feed)`;
          } else if (hasSelector) {
            // H07: Strict selector watch — NEVER fall back to full page text or overwrite baseline on miss!
            const selText = extractBySimpleSelector(rawText, entry.css_selector);
            if (!selText) {
              const msg = `Selector did not match: ${entry.css_selector}`;
              const wRes = this.db.recordWatchCheck(itemId, { httpStatus, healthDetail: msg, ...completionGuard });
              if (!wRes?.committed) return { itemId, skipped: true, staleUrlRevision: true };
              this.onDataChange('scanner');
              return { itemId, error: msg, selectorMissing: true };
            }
            extractedText = selText;
            sourceType = 'selector-html';
            healthDetail = `${res.status} OK (CSS)`;
          } else {
            // Try RSS/Atom auto-discovery on first check in 'auto' mode
            if (entry.fetch_mode === 'auto' && !entry.feed_url) {
              const foundFeed = discoverFeedUrl(rawText, url);
              let allowDiscoveredFeed = !!foundFeed;
              // L03 (Review v5): Never follow a public page's discovered feed onto a private/local-network host!
              if (allowDiscoveredFeed) {
                try {
                  const pagePrivate = isPrivateHostname(new URL(url).hostname);
                  const feedPrivate = isPrivateHostname(new URL(foundFeed).hostname);
                  if (!pagePrivate && feedPrivate) allowDiscoveredFeed = false;
                } catch {
                  allowDiscoveredFeed = false;
                }
              }
              if (allowDiscoveredFeed && !(background && this.isOfflineMode())) {
                try {
                  const feedRes = await fetchTextWithLimits(foundFeed, {}, { timeoutMs: 6000, signal: bgSignal });
                  if (feedRes.ok) {
                    const feedTxt = extractFeedText(feedRes.text);
                    if (feedTxt) {
                      discoveredFeed = foundFeed;
                      extractedText = feedTxt;
                      sourceType = 'rss';
                      healthDetail = `${res.status} OK (RSS discovered)`;
                    }
                  }
                } catch {
                  // Stick with HTML readability
                }
              }
            }
            if (!extractedText) {
              extractedText = extractReadableText(rawText);
              sourceType = 'html';
              healthDetail = `${res.status} OK`;
            }
          }
        }
      }
    } catch (err) {
      // v4 H02: Policy-driven offline cancellation must preserve due time & last successful status without error.
      if (background && (bgCtrl?._offlineAborted || err?._offlineAborted || (bgCtrl?.signal?.aborted && this.isOfflineMode()))) {
        return { itemId, skipped: true, skippedOffline: true };
      }
      const msg = err?.name === 'AbortError' ? 'Request timed out' : String(err?.message || err);
      // M01 (Review v3): Conditional transactional completion on failure — NEVER mark a replacement URL or disabled/deleted watch broken!
      const wRes = this.db.recordWatchCheck(itemId, {
        httpStatus: 0,
        healthDetail: msg,
        nextWatchStatus: 'error',
        ...completionGuard,
      });
      if (!wRes?.committed) {
        return { itemId, skipped: true, staleUrlRevision: true };
      }
      this.onDataChange('scanner');
      return { itemId, error: msg };
    } finally {
      cleanupBg();
    }

    // H05: Reject stale completion if item's URL changed while scan was in flight!
    const latestItem = this.db.getItem(itemId);
    if (!latestItem || Number(latestItem.url_revision || 1) !== startUrlRev) {
      return { itemId, skipped: true, staleUrlRevision: true };
    }

    // Apply ignore regex before hashing/diffing if configured
    const normalizedText =
      entry.condition_type === 'ignore'
        ? applyIgnoreRegex(extractedText, entry.condition_value)
        : extractedText;
    const contentHash = fnv1aHash(normalizedText);

    // R06 + H07 + H09: Compare strictly against independent watch_baselines keyed by (item_id, config_key)!
    const effectiveEntry = { ...entry, feed_url: discoveredFeed || entry.feed_url || '' };
    const configKey = buildWatchConfigKey(effectiveEntry, sourceType);
    const prevBase = this.db.getWatchBaseline(itemId, configKey);

    // First baseline capture for this source/config: commit baseline without firing false alert
    if (!prevBase) {
      const cRes = this.db.commitWatchScanResult(itemId, {
        configKey,
        contentHash,
        extractedText: normalizedText,
        httpStatus,
        healthDetail,
        feedUrl: discoveredFeed,
        changed: false,
        nextWatchStatus: entry.enabled ? 'watching' : null,
        ...completionGuard,
      });
      if (!cRes?.committed) return { itemId, skipped: true, staleUrlRevision: true };
      this.onDataChange('scanner');
      return { itemId, baseline: true, httpStatus, healthDetail, sourceType };
    }

    if (prevBase.content_hash === contentHash) {
      const cRes = this.db.commitWatchScanResult(itemId, {
        configKey,
        contentHash,
        extractedText: normalizedText,
        httpStatus,
        healthDetail,
        feedUrl: discoveredFeed,
        changed: false,
        nextWatchStatus: entry.watch_status === 'error' && entry.enabled ? 'watching' : null,
        ...completionGuard,
      });
      if (!cRes?.committed) return { itemId, skipped: true, staleUrlRevision: true };
      this.onDataChange('scanner');
      return { itemId, changed: false, httpStatus, healthDetail, sourceType };
    }

    const diff = computeLineDiff(prevBase.extracted_text, normalizedText);
    const triggered = evaluateTriggerCondition(entry.condition_type, entry.condition_value, diff, normalizedText);

    if (!triggered) {
      const cRes = this.db.commitWatchScanResult(itemId, {
        configKey,
        contentHash,
        extractedText: normalizedText,
        httpStatus,
        healthDetail,
        feedUrl: discoveredFeed,
        changed: false,
        ...completionGuard,
      });
      if (!cRes?.committed) return { itemId, skipped: true, staleUrlRevision: true };
      this.onDataChange('scanner');
      return { itemId, changed: false, filteredOut: true };
    }

    // Update triggered! Commit baseline + change record atomically BEFORE dispatching alerts (R06)
    const now = Date.now();
    const silenced = this.isAlertsSilenced(new Date(now));
    const cooldownMs = Math.max(5, entry.cooldown_min || 60) * 60000;
    const canAutoOpen =
      !silenced &&
      !!entry.auto_open_chrome &&
      (!entry.last_auto_opened_at || now - entry.last_auto_opened_at >= cooldownMs);

    const cRes = this.db.commitWatchScanResult(itemId, {
      configKey,
      contentHash,
      extractedText: normalizedText,
      httpStatus,
      healthDetail,
      feedUrl: discoveredFeed,
      changed: true,
      diffOld: diff.diffOld,
      diffNew: diff.diffNew,
      autoOpened: false,
      nextWatchStatus: 'updated',
      ...completionGuard,
    });
    if (!cRes?.committed) return { itemId, skipped: true, staleUrlRevision: true };

    let autoOpened = false;
    if (canAutoOpen) {
      const policy = classifyLaunchUrl(url);
      try {
        if (this.bridge?.isConnected() && policy.canChromeOpen) {
          await this.bridge.callExtension('tabs.open', { url: policy.url });
          autoOpened = true;
        } else if (this.app && policy.canShellOpen) {
          await this.app.shell.open(policy.url);
          autoOpened = true;
        }
        if (autoOpened) {
          this.db.recordWatchCheck(itemId, { autoOpened: true, healthDetail, ...completionGuard });
        }
      } catch {
        // non-fatal
      }
    }

    // Native Windows Toast Notification
    if (entry.toast_enabled && !silenced && this.app) {
      const preview = (diff.diffNew || 'Page content changed').split('\n')[0].slice(0, 120);
      try {
        this.app.notify(`Updated: ${entry.title}`, preview, { id: `scan:${itemId}` });
      } catch {
        // ignore notification errors
      }
    }

    // Push alert event to frontend (for optional Web Audio / custom sound & live banner)
    if (this.app) {
      this.app.push('scanner-alert', {
        itemId,
        title: entry.title,
        url,
        soundEnabled: !!entry.sound_enabled && !silenced,
        soundName: entry.sound_name || 'chime',
        diffNew: diff.diffNew,
      });
    }

    this.onDataChange('scanner');
    return { itemId, changed: true, autoOpened, diff, sourceType };
  }

  // Capture a clean offline readable snapshot for the Reader Pane without altering watch_baselines or watch_status (R06 + H04 + H05)
  async captureOfflineSnapshot(itemId, { background = true, allowNetworkInOffline = false } = {}) {
    const item = this.db.getItem(itemId);
    if (!item) throw new Error('Item not found');
    if (!/^https?:\/\//i.test(item.url)) {
      throw new Error('Offline snapshots are supported for http(s) links only');
    }
    const startUrlRev = Number(item.url_revision || 1);

    let extractedText = '';

    // 1. If this URL is already open in Chrome, read the live rendered DOM (local Chrome IPC — zero external network!)
    if (this.bridge?.isConnected()) {
      try {
        const liveRes = await this.bridge.callExtension(
          'scanner.fetchPage',
          { url: item.url, useOpenTab: true, onlyOpenTab: true, timeoutMs: 7000 },
          8000
        );
        if (liveRes?.ok && liveRes.text && liveRes.text.trim().length >= 40) {
          extractedText = looksLikeRawHtml(liveRes.text)
            ? extractReadableText(liveRes.text)
            : liveRes.text.trim().slice(0, 16000);
        }
      } catch {
        // Fall through to offline policy check before any network fetch
      }
    }

    // 2. H04: Centralized offline policy enforcement (rechecked right after awaiting Chrome DOM!)
    if (!extractedText) {
      if (this.isOfflineMode() && (background || !allowNetworkInOffline)) {
        return {
          captured: false,
          skippedOffline: true,
          changed: false,
          snapshots: this.db.listSnapshots(itemId, 5),
        };
      }

      const { controller: bgCtrl, signal: bgSignal, cleanup: cleanupBg } = this._createBackgroundSignal(background);
      let res;
      try {
        res = await fetchTextWithLimits(item.url, {}, { timeoutMs: 10000, signal: bgSignal });
      } catch (err) {
        if (background && (bgCtrl?._offlineAborted || err?._offlineAborted || (bgCtrl?.signal?.aborted && this.isOfflineMode()))) {
          return {
            captured: false,
            skippedOffline: true,
            changed: false,
            snapshots: this.db.listSnapshots(itemId, 5),
          };
        }
        throw err;
      } finally {
        cleanupBg();
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText || 'Error'}`.trim());
      }
      const raw = res.text;
      const ct = res.contentType;
      extractedText =
        ct.includes('xml') || ct.includes('rss') || ct.includes('atom')
          ? extractFeedText(raw) || extractReadableText(raw)
          : extractReadableText(raw);
    }

    if (!extractedText) {
      throw new Error('Could not extract readable text from this page (try opening it in Chrome first or using Live Preview)');
    }

    // H05: Reject stale capture if item's URL changed while capture was in flight!
    const latestItem = this.db.getItem(itemId);
    if (!latestItem || Number(latestItem.url_revision || 1) !== startUrlRev) {
      return {
        captured: false,
        staleUrlRevision: true,
        changed: false,
        snapshots: this.db.listSnapshots(itemId, 5),
      };
    }

    const contentHash = fnv1aHash(extractedText);
    const prev = this.db.getLatestSnapshot(itemId);
    let savedId = null;
    if (!prev || prev.content_hash !== contentHash) {
      savedId = this.db.saveSnapshot(itemId, {
        contentHash,
        extractedText,
        url: item.url,
        urlRevision: startUrlRev,
      });
    }
    if (savedId === null && (!prev || prev.content_hash !== contentHash)) {
      return {
        captured: false,
        staleUrlRevision: true,
        changed: false,
        snapshots: this.db.listSnapshots(itemId, 5),
      };
    }
    this.onDataChange('reader');
    return {
      captured: true,
      changed: !prev || prev.content_hash !== contentHash,
      snapshots: this.db.listSnapshots(itemId, 5),
    };
  }

  // Bounded concurrent work queue with per-host serialization (R09) and mid-batch offline policy check (v4 H02)
  async _runBoundedWatchQueue(items, concurrency = SCAN_QUEUE_CONCURRENCY, { background = false } = {}) {
    const queue = [...items];
    const activeHosts = new Set();
    let scanned = 0;
    let updated = 0;
    let skippedOffline = false;

    const worker = async () => {
      while (queue.length > 0) {
        if (background && this.isOfflineMode()) {
          skippedOffline = true;
          break;
        }
        let pickedIdx = -1;
        let pickedHost = '__other__';
        for (let i = 0; i < queue.length; i++) {
          const h = extractDomain(queue[i].url || '') || '__other__';
          if (!activeHosts.has(h)) {
            pickedIdx = i;
            pickedHost = h;
            break;
          }
        }
        if (pickedIdx === -1) {
          await new Promise((r) => setTimeout(r, 15));
          continue;
        }
        if (background && this.isOfflineMode()) {
          skippedOffline = true;
          break;
        }
        const entry = queue.splice(pickedIdx, 1)[0];
        activeHosts.add(pickedHost);
        try {
          const res = await this.scanItem(entry.item_id || entry.id, { background }).catch(() => null);
          if (res?.skippedOffline) skippedOffline = true;
          if (!res?.skipped) scanned++;
          if (res?.changed) updated++;
        } finally {
          activeHosts.delete(pickedHost);
        }
      }
    };

    const workerCount = Math.min(Math.max(1, concurrency), Math.max(1, items.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return { scanned, updated, skippedOffline };
  }

  async scanDueWatches(limit = 60) {
    if (this.isOfflineMode()) {
      return { scanned: 0, updated: 0, skippedOffline: true, ...this.getMetrics() };
    }
    if (this.scanning) return { scanned: 0, updated: 0, ...this.getMetrics() };
    this.scanning = true;
    try {
      const due = this.db.listDueWatches(Date.now(), limit);
      const res = await this._runBoundedWatchQueue(due, SCAN_QUEUE_CONCURRENCY, { background: true });
      return { ...res, ...this.getMetrics() };
    } finally {
      this.scanning = false;
    }
  }

  async scanAllEnabled() {
    if (this.scanning) return { scanned: 0, updated: 0, ...this.getMetrics() };
    this.scanning = true;
    try {
      const entries = this.db.listScannerEntries().filter((e) => e.enabled);
      const res = await this._runBoundedWatchQueue(entries, SCAN_QUEUE_CONCURRENCY, { background: false });
      return { ...res, ...this.getMetrics() };
    } finally {
      this.scanning = false;
    }
  }

  // Independent Link-Health audit: records last_health_check on EVERY link and NEVER mutates watch state (R07)
  // v4 H02: Enforces offline_no_background_network before every item and before HEAD->GET fallback retries.
  async runHealthAuditBatch(limit = 8, { background = false } = {}) {
    if (this.isOfflineMode()) {
      return { checked: 0, broken: 0, skippedOffline: true };
    }
    const candidates = this.db.listItemsForHealthAudit(limit);
    let checked = 0;
    let broken = 0;
    let skippedOffline = false;
    const { controller: bgCtrl, signal: bgSignal, cleanup: cleanupBg } = this._createBackgroundSignal(background);

    try {
      for (const item of candidates) {
        if (this.isOfflineMode()) {
          skippedOffline = true;
          break;
        }
        const checkedAt = Date.now();
        try {
          let res = await fetchTextWithLimits(item.url, { method: 'HEAD' }, { timeoutMs: 6500, readBody: false, signal: bgSignal });
          // Some servers reject HEAD with 405/403/400 — retry with lightweight bounded GET only if still online
          if (res.status === 405 || res.status === 403 || res.status === 400) {
            if (this.isOfflineMode()) {
              skippedOffline = true;
              break;
            }
            res = await fetchTextWithLimits(item.url, { method: 'GET' }, { timeoutMs: 7500, readBody: false, signal: bgSignal });
          }
          checked++;
          if (res.status >= 400) {
            const hRes = this.db.recordHealthCheck(item.id, {
              status: 'error',
              httpStatus: res.status,
              detail: `HTTP ${res.status} ${res.statusText || 'Error'}`.trim(),
              checkedAt,
              expectedUrl: item.url,
            });
            if (hRes?.committed) broken++;
          } else {
            this.db.recordHealthCheck(item.id, {
              status: 'ok',
              httpStatus: res.status,
              detail: `${res.status} OK`,
              checkedAt,
              expectedUrl: item.url,
            });
          }
        } catch (err) {
          if (bgCtrl?._offlineAborted || err?._offlineAborted || (bgCtrl?.signal?.aborted && this.isOfflineMode())) {
            skippedOffline = true;
            break;
          }
          checked++;
          const msg = err?.name === 'AbortError' ? 'Timed out' : 'Unreachable';
          const hRes = this.db.recordHealthCheck(item.id, {
            status: 'error',
            httpStatus: 0,
            detail: msg,
            checkedAt,
            expectedUrl: item.url,
          });
          if (hRes?.committed) broken++;
        }
      }
    } finally {
      cleanupBg();
    }

    if (checked > 0) this.onDataChange('scanner');
    return { checked, broken, ...(skippedOffline ? { skippedOffline: true } : {}) };
  }

  // ── Snooze / Resurface Later Processor ─────────────────────────────────────

  async processDueSnoozes(nowMs = Date.now()) {
    const due = this.db.listDueSnoozes(nowMs);
    if (due.length === 0) return { resurfaced: 0 };

    const silenced = this.isAlertsSilenced(new Date(nowMs));
    let resurfaced = 0;

    for (const item of due) {
      this.db.clearItemSnooze(item.id);
      this.db.setItemWatchStatus(item.id, 'updated');
      resurfaced++;

      if (!silenced && item.snooze_auto_open) {
        const policy = classifyLaunchUrl(item.url);
        try {
          if (this.bridge?.isConnected() && policy.canChromeOpen) {
            await this.bridge.callExtension('tabs.open', { url: policy.url });
          } else if (this.app && policy.canShellOpen) {
            await this.app.shell.open(policy.url);
          }
        } catch {
          // non-fatal
        }
      }

      if (!silenced && this.app) {
        try {
          this.app.notify(`⏰ Reminder: ${item.title}`, item.domain || item.url, { id: `snooze:${item.id}` });
        } catch {
          // ignore
        }
      }

      if (this.app) {
        this.app.push('scanner-alert', {
          itemId: item.id,
          title: `⏰ ${item.title}`,
          url: item.url,
          soundEnabled: !silenced,
          soundName: 'bell',
          isSnooze: true,
        });
      }
    }

    this.onDataChange('all');
    return { resurfaced };
  }

  // ── Auto-Sweep Stale Chrome Tabs ───────────────────────────────────────────

  getAutoSweepSettings() {
    const allowlistRaw = this.db.getSetting('sweep_allowlist', 'mail.google.com,calendar.google.com,localhost');
    const allowlist = allowlistRaw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    return {
      enabled: this.db.getSetting('sweep_enabled', 'false') === 'true',
      hours: Math.max(1, Number(this.db.getSetting('sweep_hours', '24')) || 24),
      skipPinned: this.db.getSetting('sweep_skip_pinned', 'true') !== 'false',
      skipAudible: this.db.getSetting('sweep_skip_audible', 'true') !== 'false',
      folderId: this.db.getSetting('sweep_folder_id', '') || null,
      allowlist,
      allowlistText: allowlistRaw,
    };
  }

  getStaleTabs(nowMs = Date.now()) {
    const cfg = this.getAutoSweepSettings();
    const live = this.bridge?.getLiveState();
    if (!live?.connected || !Array.isArray(live.tabs)) return [];

    const cutoffMs = cfg.hours * 3600 * 1000;
    const allowSet = new Set(cfg.allowlist);

    return live.tabs.filter((t) => {
      if (!isStorableUrl(t.url)) return false;
      if (t.active) return false;
      if (cfg.skipPinned && t.pinned) return false;
      if (cfg.skipAudible && t.audible) return false;
      const dom = (t.domain || extractDomain(t.url) || '').toLowerCase();
      if (dom && (allowSet.has(dom) || cfg.allowlist.some((a) => dom.endsWith(`.${a}`)))) {
        return false;
      }
      if (!t.lastAccessed) return false;
      return nowMs - t.lastAccessed >= cutoffMs;
    });
  }

  async runAutoSweepNow(nowMs = Date.now()) {
    const stale = this.getStaleTabs(nowMs);
    if (stale.length === 0) return { swept: 0, stashed: 0, skipped: 0, failed: 0, tabs: [] };

    const cfg = this.getAutoSweepSettings();
    const expectedTabs = [];
    for (const t of stale) {
      this.db.stashTab({
        url: t.url,
        title: t.title,
        favIconUrl: t.favIconUrl || '',
        folderId: cfg.folderId || null,
        note: `Auto-swept after ${Math.round((nowMs - t.lastAccessed) / 3600000)}h untouched`,
        keepFiled: true,
      });
      expectedTabs.push({
        id: t.id,
        url: t.url,
        skipPinned: cfg.skipPinned,
        skipActive: true,
        skipAudible: cfg.skipAudible,
      });
    }

    let closedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    if (expectedTabs.length > 0 && this.bridge?.isConnected()) {
      try {
        const closeRes = await this.bridge.callExtension('tabs.close', { expectedTabs });
        if (Array.isArray(closeRes?.closedTabIds)) {
          closedCount = closeRes.closedTabIds.length;
          skippedCount = (closeRes.skippedTabs || []).length;
          failedCount = (closeRes.failedTabIds || []).length;
        } else if (typeof closeRes?.closed === 'number') {
          closedCount = closeRes.closed;
        }
      } catch {
        failedCount = expectedTabs.length;
      }
    } else if (expectedTabs.length > 0) {
      failedCount = expectedTabs.length;
    }

    this.onDataChange('inbox');
    return {
      swept: closedCount,
      stashed: expectedTabs.length,
      skipped: skippedCount,
      failed: failedCount,
    };
  }
}
