// Chrome-Band Local Summarizer Engine (Phase 3.1)
// Uses Chrome 138+ Built-in Summarizer API (Gemini Nano, 0 MB bundled weight)
// with graceful detection of legacy ai.summarizer and honest status reporting.

const MAX_INPUT_CHARS = 14000;

function normalizeAvailability(raw) {
  const s = String(raw || '').toLowerCase();
  if (s === 'available' || s === 'readily') return 'available';
  if (s === 'downloadable' || s === 'after-download') return 'downloadable';
  if (s === 'downloading') return 'downloading';
  return 'unavailable';
}

function getSummarizerApi() {
  if (typeof globalThis.Summarizer !== 'undefined' && typeof globalThis.Summarizer.create === 'function') {
    return { kind: 'standard', api: globalThis.Summarizer };
  }
  if (globalThis.ai?.summarizer && typeof globalThis.ai.summarizer.create === 'function') {
    return { kind: 'legacy', api: globalThis.ai.summarizer };
  }
  return { kind: 'none', api: null };
}

function mapType(type, legacy = false) {
  if (type === 'key-points' || type === 'keypoints') return 'key-points';
  if (type === 'teaser') return 'teaser';
  if (type === 'headline') return 'headline';
  return legacy ? 'tl;dr' : 'tldr';
}

function mapLength(length) {
  if (length === 'short' || length === 'long') return length;
  return 'medium';
}

export function cleanTextForSummary(rawText) {
  return String(rawText || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_INPUT_CHARS);
}

export async function checkSummarizerAvailability(opts = {}) {
  const { kind, api } = getSummarizerApi();
  if (!api) {
    return {
      status: 'unavailable',
      raw: 'missing',
      api: 'none',
      detail: 'Chrome Built-in Summarizer API not detected (requires Chrome 138+ with Gemini Nano support).',
    };
  }

  const reqOpts = {
    type: mapType(opts.type, kind === 'legacy'),
    format: 'plain-text',
    length: mapLength(opts.length),
  };

  try {
    let raw = 'unavailable';
    if (kind === 'standard' && typeof api.availability === 'function') {
      try {
        raw = await api.availability(reqOpts);
      } catch {
        raw = await api.availability();
      }
    } else if (kind === 'legacy' && typeof api.capabilities === 'function') {
      const caps = await api.capabilities();
      raw = caps?.available || 'no';
    }

    const status = normalizeAvailability(raw);
    const detailMap = {
      available: 'Chrome Gemini Nano Ready (on-device · 0 MB bundled)',
      downloadable: 'Gemini Nano available — downloads automatically on first click in extension popup',
      downloading: 'Gemini Nano model is currently downloading in Chrome…',
      unavailable: 'Gemini Nano unavailable on this Chrome/device (check chrome://on-device-internals)',
    };
    return {
      status,
      raw: String(raw),
      api: kind,
      detail: detailMap[status] || detailMap.unavailable,
    };
  } catch (err) {
    return {
      status: 'unavailable',
      raw: 'error',
      api: kind,
      detail: String(err?.message || err),
    };
  }
}

export async function summarizeLocalText({
  text,
  type = 'tldr',
  length = 'medium',
  context = '',
  requireGestureNotice = false,
  onProgress = null,
  onChunk = null,
} = {}) {
  const cleaned = cleanTextForSummary(text);
  if (cleaned.length < 40) {
    throw new Error('Not enough readable text on this page to summarize.');
  }

  const { kind, api } = getSummarizerApi();
  if (!api) {
    throw new Error(
      'Chrome Built-in Summarizer API is not available in this Chrome version (requires Chrome 138+ with Gemini Nano).'
    );
  }

  const avail = await checkSummarizerAvailability({ type, length });
  if (avail.status === 'unavailable') {
    throw new Error(avail.detail);
  }
  if (avail.status === 'downloadable' && requireGestureNotice) {
    throw new Error(
      'Gemini Nano needs a 1-time click in Chrome to start downloading: open the Chrome-Band extension popup, check "✨ Summarize", and stash one tab.'
    );
  }

  const createOptions = {
    type: mapType(type, kind === 'legacy'),
    format: 'plain-text',
    length: mapLength(length),
    sharedContext: context
      ? String(context).slice(0, 400)
      : 'Concise 1 to 10 sentence summary for a personal bookmark and tab organizer.',
    monitor(m) {
      if (!m || typeof m.addEventListener !== 'function') return;
      m.addEventListener('downloadprogress', (e) => {
        if (typeof onProgress === 'function') {
          const pct = e?.total ? Math.round((e.loaded / e.total) * 100) : Math.round((e?.loaded || 0) * 100);
          onProgress(Math.max(0, Math.min(100, pct)));
        }
      });
    },
  };

  let summarizer = null;
  try {
    try {
      summarizer = await api.create(createOptions);
    } catch (firstErr) {
      // Compatibility fallback if Chrome expects 'tl;dr' instead of 'tldr'
      if (createOptions.type === 'tldr') {
        summarizer = await api.create({ ...createOptions, type: 'tl;dr' });
      } else {
        throw firstErr;
      }
    }

    const callOpts = context ? { context: String(context).slice(0, 400) } : undefined;

    if (typeof onChunk === 'function' && typeof summarizer.summarizeStreaming === 'function') {
      const stream = summarizer.summarizeStreaming(cleaned, callOpts);
      let latest = '';
      for await (const chunk of stream) {
        const piece = String(chunk || '');
        // Chrome 138+ streaming yields incremental deltas; older drafts yielded full cumulative text.
        if (latest && piece.startsWith(latest)) {
          latest = piece;
        } else {
          latest += piece;
        }
        onChunk(latest.trim());
      }
      const finalText = latest.trim();
      if (!finalText) throw new Error('Chrome Summarizer returned an empty summary.');
      return {
        summary: finalText,
        provider: 'chrome-gemini-nano',
        type: mapType(type, false),
        length: mapLength(length),
      };
    }

    const result = await summarizer.summarize(cleaned, callOpts);
    const finalText = String(result || '').trim();
    if (!finalText) throw new Error('Chrome Summarizer returned an empty summary.');
    return {
      summary: finalText,
      provider: 'chrome-gemini-nano',
      type: mapType(type, false),
      length: mapLength(length),
    };
  } finally {
    if (summarizer && typeof summarizer.destroy === 'function') {
      try {
        summarizer.destroy();
      } catch {
        // ignore cleanup error
      }
    }
  }
}
