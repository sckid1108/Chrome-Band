// Chrome-Band Offscreen Window Document (Phase 3.1)
// Provides a real Window context so window.Summarizer (Chrome Gemini Nano) can run
// when Chrome-Band Desktop requests an on-demand Reader or Diff summary.

import { checkSummarizerAvailability, summarizeLocalText } from './summarizer.js';

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;

  (async () => {
    try {
      if (msg.type === 'offscreen.aiStatus') {
        const status = await checkSummarizerAvailability(msg.options || {});
        sendResponse({ ok: true, ...status });
        return;
      }

      if (msg.type === 'offscreen.summarize') {
        const res = await summarizeLocalText({
          text: msg.text || '',
          type: msg.summaryType || 'tldr',
          length: msg.length || 'medium',
          context: msg.context || '',
          requireGestureNotice: true,
        });
        sendResponse({ ok: true, ...res });
        return;
      }

      if (msg.type === 'offscreen.querySelector') {
        const doc = new DOMParser().parseFromString(String(msg.html || ''), 'text/html');
        const el = doc.querySelector(String(msg.selector || ''));
        if (!el) {
          sendResponse({ ok: true, matched: false, text: '' });
          return;
        }
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        sendResponse({ ok: true, matched: true, text });
        return;
      }

      sendResponse({ ok: false, error: `Unknown offscreen message: ${msg.type}` });
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();

  return true;
});
