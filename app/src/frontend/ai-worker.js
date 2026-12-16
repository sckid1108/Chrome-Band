// Chrome-Band Shared Offline AI Web Worker (Phase 3.2 + Phase 3.3)
// Hosts BOTH packaged offline ONNX models via 127.0.0.1 bridge (zero remote downloads ever):
//   1. Xenova/bge-small-en-v1.5  (feature-extraction, loaded only when Semantic Search is ON)
//   2. Xenova/flan-t5-small      (text2text-generation, loaded on demand & auto-unloaded after 2m idle)

const BGE_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';
const SUMMARIZER_MODEL_ID = 'Xenova/flan-t5-small';

let tfMod = null;
let configuredPort = null;
let preferredDevices = null;

let extractor = null;
let extractorDevice = 'unloaded';
let extractorModelId = 'Xenova/bge-small-en-v1.5';

let summarizer = null;
let summarizerDevice = 'unloaded';

async function ensureTransformers(bridgePort = 47821) {
  if (tfMod && configuredPort === bridgePort) return tfMod;

  const baseUrl = `http://127.0.0.1:${bridgePort}/ai`;
  const mod = await import(`${baseUrl}/transformers.min.js`);
  const { env } = mod;

  // Strictly local offline: point Transformers.js host exclusively to our 127.0.0.1 packaged bridge.
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.remoteHost = `${baseUrl}/models/`;
  env.remotePathTemplate = '{model}/';
  env.useBrowserCache = false;
  if ('useWasmCache' in env) env.useWasmCache = false;

  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = {
      mjs: `${baseUrl}/ort/ort-wasm-simd-threaded.asyncify.mjs`,
      wasm: `${baseUrl}/ort/ort-wasm-simd-threaded.asyncify.wasm`,
    };
    // Single-threaded WASM avoids COOP/COEP SharedArrayBuffer restrictions in WebView2.
    env.backends.onnx.wasm.numThreads = 1;
  }

  let canUseWebGpu = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.gpu) {
      const adapter = await navigator.gpu.requestAdapter();
      canUseWebGpu = !!adapter;
    }
  } catch {
    canUseWebGpu = false;
  }

  preferredDevices = canUseWebGpu ? ['webgpu', 'wasm'] : ['wasm'];
  tfMod = mod;
  configuredPort = bridgePort;
  return mod;
}

async function initEmbedder({ bridgePort = 47821, modelId = 'Xenova/bge-small-en-v1.5' }) {
  if (extractor && extractorModelId === modelId) {
    return { device: extractorDevice, modelId: extractorModelId };
  }
  const { pipeline } = await ensureTransformers(bridgePort);
  let lastErr = null;
  for (const device of preferredDevices) {
    try {
      const pipe = await pipeline('feature-extraction', modelId, {
        device,
        dtype: 'q8',
      });
      if (typeof pipe?.tokenizer !== 'function') {
        throw new Error('Embedder tokenizer failed to initialize from packaged local model');
      }
      extractor = pipe;
      extractorDevice = device;
      extractorModelId = modelId;
      return { device: extractorDevice, modelId: extractorModelId };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to load packaged offline bge-small-en-v1.5 model');
}

async function unloadEmbedder() {
  if (extractor) {
    try {
      if (typeof extractor.dispose === 'function') await extractor.dispose();
    } catch {
      // ignore
    }
    extractor = null;
    extractorDevice = 'unloaded';
  }
  return { unloaded: true };
}

async function embedTexts({ texts = [], isQuery = false }) {
  if (!extractor) throw new Error('Semantic model not initialized');
  const clean = (Array.isArray(texts) ? texts : []).map((t) => {
    const s = String(t || '').trim().slice(0, 1800) || 'untitled';
    return isQuery ? `${BGE_QUERY_PREFIX}${s}` : s;
  });
  if (clean.length === 0) return [];

  const vectors = [];
  for (const text of clean) {
    const out = await extractor(text, { pooling: 'mean', normalize: true });
    vectors.push(new Float32Array(out.data));
  }
  return vectors;
}

async function initSummarizer({ bridgePort = 47821 }) {
  if (summarizer) {
    return { device: summarizerDevice, modelId: SUMMARIZER_MODEL_ID };
  }
  const { pipeline } = await ensureTransformers(bridgePort);
  // T5 seq2seq quantized decoder runs most reliably on WASM; try WASM first for stability & speed on flan-t5-small
  let lastErr = null;
  for (const device of ['wasm', ...preferredDevices.filter((d) => d !== 'wasm')]) {
    try {
      const pipe = await pipeline('text2text-generation', SUMMARIZER_MODEL_ID, {
        device,
        dtype: 'q8',
      });
      if (typeof pipe?.tokenizer !== 'function') {
        throw new Error('flan-t5-small tokenizer failed to initialize from packaged local model');
      }
      summarizer = pipe;
      summarizerDevice = device;
      return { device: summarizerDevice, modelId: SUMMARIZER_MODEL_ID };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to load packaged offline flan-t5-small model');
}

async function unloadSummarizer() {
  if (summarizer) {
    try {
      if (typeof summarizer.dispose === 'function') await summarizer.dispose();
    } catch {
      // ignore
    }
    summarizer = null;
    summarizerDevice = 'unloaded';
  }
  return { unloaded: true };
}

function splitChunksForT5(rawText, maxChunkChars = 1350, maxChunks = 3) {
  const clean = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChunkChars) return [clean];

  const sentences = clean.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [clean];
  const chunks = [];
  let cur = '';
  for (const s of sentences) {
    if ((cur + ' ' + s).trim().length > maxChunkChars && cur.length > 0) {
      chunks.push(cur.trim());
      cur = s.trim();
      if (chunks.length >= maxChunks) break;
    } else {
      cur = (cur + ' ' + s).trim();
    }
  }
  if (cur && chunks.length < maxChunks) chunks.push(cur.trim());
  return chunks;
}

async function runOfflineSummarize({
  bridgePort = 47821,
  text = '',
  type = 'tldr',
  length = 'medium',
  mode = 'article',
  context = '',
}) {
  await initSummarizer({ bridgePort });

  const maxTokens = length === 'short' ? 72 : length === 'long' ? 180 : 120;
  const minTokens = length === 'short' ? 18 : length === 'long' ? 50 : 30;

  if (mode === 'diff') {
    const snippet = String(text || '').trim().slice(0, 1450);
    const prompt = `Summarize clearly in 1 to 3 sentences what changed between the removed and added lines:\n${snippet}`;
    const out = await summarizer(prompt, {
      max_new_tokens: 96,
      min_new_tokens: 14,
      repetition_penalty: 1.25,
      no_repeat_ngram_size: 3,
      do_sample: false,
    });
    const summary = String(out?.[0]?.generated_text || '').trim();
    if (!summary) throw new Error('Offline flan-t5-small returned an empty diff summary.');
    return { summary, provider: 'offline-flan-t5-small', device: summarizerDevice };
  }

  const maxChunks = length === 'short' ? 1 : length === 'long' ? 3 : 2;
  const chunks = splitChunksForT5(text, 1350, maxChunks);
  if (chunks.length === 0) throw new Error('Not enough readable text to summarize.');

  const partSummaries = [];
  for (const chunk of chunks) {
    const prompt =
      type === 'key-points'
        ? `List the main takeaways concisely:\n${chunk}`
        : `Summarize the following text concisely:\n${chunk}`;
    const out = await summarizer(prompt, {
      max_new_tokens: Math.round(maxTokens / Math.max(1, chunks.length === 1 ? 1 : 1.3)),
      min_new_tokens: Math.min(minTokens, 28),
      repetition_penalty: 1.25,
      no_repeat_ngram_size: 3,
      do_sample: false,
    });
    const piece = String(out?.[0]?.generated_text || '').trim();
    if (piece) partSummaries.push(piece);
  }

  let finalSummary = '';
  if (type === 'key-points') {
    const bullets = partSummaries
      .join(' ')
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.replace(/^[-•*]\s*/, '').trim())
      .filter((s) => s.length > 8)
      .slice(0, length === 'short' ? 3 : length === 'long' ? 8 : 5);
    finalSummary = bullets.length > 0 ? bullets.map((b) => `• ${b}`).join('\n') : partSummaries.join('\n');
  } else {
    finalSummary = partSummaries.join(' ').replace(/\s+/g, ' ').trim();
  }

  if (!finalSummary) throw new Error('Offline flan-t5-small returned an empty summary.');
  return { summary: finalSummary, provider: 'offline-flan-t5-small', device: summarizerDevice };
}

async function runSuggestFolderName({ bridgePort = 47821, title = '', domain = '', summary = '' }) {
  await initSummarizer({ bridgePort });
  const prompt = `Give a short 1 or 2 word folder category name for this webpage.\nTitle: ${String(title || '').slice(0, 140)}\nSite: ${String(domain || '').slice(0, 60)}\n${summary ? `Summary: ${String(summary).slice(0, 200)}\n` : ''}Folder name:`;
  const out = await summarizer(prompt, {
    max_new_tokens: 10,
    repetition_penalty: 1.2,
    do_sample: false,
  });
  const raw = String(out?.[0]?.generated_text || '')
    .replace(/["'`.,:;!?()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = raw.split(' ').filter(Boolean).slice(0, 3);
  const name = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  return { name, provider: 'offline-flan-t5-small' };
}

self.addEventListener('message', async (ev) => {
  const { id, type, payload } = ev.data || {};
  try {
    if (type === 'init') {
      const res = await initEmbedder(payload || {});
      self.postMessage({ id, ok: true, result: res });
      return;
    }
    if (type === 'unload-embedder') {
      const res = await unloadEmbedder();
      self.postMessage({ id, ok: true, result: res });
      return;
    }
    if (type === 'embed') {
      const vectors = await embedTexts(payload || {});
      const buffers = vectors.map((v) => v.buffer);
      self.postMessage({ id, ok: true, result: { buffers } }, buffers);
      return;
    }
    if (type === 'summarize') {
      const res = await runOfflineSummarize(payload || {});
      self.postMessage({ id, ok: true, result: res });
      return;
    }
    if (type === 'suggest-folder-name') {
      const res = await runSuggestFolderName(payload || {});
      self.postMessage({ id, ok: true, result: res });
      return;
    }
    if (type === 'unload-summarizer') {
      const res = await unloadSummarizer();
      self.postMessage({ id, ok: true, result: res });
      return;
    }
    throw new Error(`Unknown AI worker message type: ${type}`);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
});
