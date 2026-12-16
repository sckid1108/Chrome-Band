// Comprehensive regression test suite for Chrome-Band Software Review findings R01-R18.
// Uses Node's built-in `node:sqlite` adapter for `tjs:sqlite` (zero modifications to real user DB).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const backendDir = path.join(repoRoot, 'app', 'src', 'backend');
const frontendDir = path.join(repoRoot, 'app', 'src', 'frontend');
const extDir = path.join(repoRoot, 'extension');

// Load ChromeBandDB adapted for node:sqlite
const dbSrc = fs
  .readFileSync(path.join(backendDir, 'db.js'), 'utf8')
  .replace("import { Database } from 'tjs:sqlite';", "import { DatabaseSync as Database } from 'node:sqlite';")
  .replaceAll('stmt.finalize();', '')
  .replace('./url.js', new URL('file:///' + path.join(backendDir, 'url.js').replaceAll('\\', '/')).href);

const { ChromeBandDB } = await import('data:text/javascript;base64,' + Buffer.from(dbSrc).toString('base64'));
const { ExtensionBridge } = await import('file:///' + path.join(backendDir, 'bridge.js').replaceAll('\\', '/'));
const { UrlScanner, readTextBounded, buildWatchConfigKey } = await import(
  'file:///' + path.join(backendDir, 'scanner.js').replaceAll('\\', '/')
);
const { FaviconCache } = await import('file:///' + path.join(backendDir, 'favicons.js').replaceAll('\\', '/'));
const { canonicalizeUrl, isStorableUrl, classifyLaunchUrl, isPrivateHostname } = await import(
  'file:///' + path.join(backendDir, 'url.js').replaceAll('\\', '/')
);
const { SemanticEngine } = await import('file:///' + path.join(frontendDir, 'semantic.js').replaceAll('\\', '/'));
const { isScannerEntryBroken, renderScannerView } = await import(
  'file:///' + path.join(frontendDir, 'ui.js').replaceAll('\\', '/')
);

function attachTestProfile(bridge, profileId = 'prof_test') {
  const ws = { sendText() {}, close() {} };
  bridge._handleWsOpen(ws);
  bridge._handleWsMessage(ws, JSON.stringify({ type: 'hello', version: '0.8.0', profileId }));
  return ws;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS  ${name}`);
}

// ── R01: Save & Close Commit Receipts, Mixed Valid/Invalid, Idempotent Retry ─
await test('R01: stash & session receipts reject empty commits, track accepted/rejected IDs, and deduplicate retries', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });

  // 1. Mixed valid + invalid (about:blank) window
  const req1 = new Request('http://127.0.0.1:47821/api/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      opId: 'op_sess_1',
      name: 'Mixed Window',
      tabs: [
        { tabId: 101, url: 'https://example.org/valid', title: 'Valid' },
        { tabId: 102, url: 'about:blank', title: 'Blank' },
        { tabId: 103, url: 'chrome://newtab/', title: 'New Tab' },
      ],
    }),
  });
  const res1 = await bridge._handlePostSession(req1);
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.ok, true);
  assert.equal(body1.committed, true);
  assert.equal(body1.opId, 'op_sess_1');
  assert.deepEqual(body1.acceptedTabIds, [101]);
  assert.deepEqual(body1.rejectedTabIds, [102, 103]);

  // 2. Retry with same opId returns prior receipt and creates ONLY ONE session
  const reqRetry = new Request('http://127.0.0.1:47821/api/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      opId: 'op_sess_1',
      name: 'Mixed Window',
      tabs: [{ tabId: 101, url: 'https://example.org/valid', title: 'Valid' }],
    }),
  });
  const resRetry = await bridge._handlePostSession(reqRetry);
  const bodyRetry = await resRetry.json();
  assert.equal(bodyRetry.replayedReceipt, true);
  assert.equal(bodyRetry.sessionId, body1.sessionId);
  assert.equal(db.listSessionSummaries().length, 1);

  // 3. Empty/all-invalid commit MUST fail with HTTP 400 (never ok: true!)
  const reqEmpty = new Request('http://127.0.0.1:47821/api/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      opId: 'op_empty',
      name: 'Only Blank',
      tabs: [{ tabId: 201, url: 'about:blank', title: 'Blank' }],
    }),
  });
  const resEmpty = await bridge._handlePostSession(reqEmpty);
  assert.equal(resEmpty.status, 400);
  const bodyEmpty = await resEmpty.json();
  assert.equal(bodyEmpty.ok, false);
  assert.equal(bodyEmpty.committed, false);

  // 4. Stash endpoint refuses empty commit & supports idempotent receipt
  const stashReq = new Request('http://127.0.0.1:47821/api/stash', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      opId: 'op_stash_1',
      tabs: [
        { tabId: 301, url: 'https://example.org/doc', title: 'Doc' },
        { tabId: 302, url: 'about:blank', title: 'Blank' },
      ],
    }),
  });
  const stashRes = await (await bridge._handlePostStash(stashReq)).json();
  assert.equal(stashRes.ok, true);
  assert.deepEqual(stashRes.acceptedTabIds, [301]);
  assert.deepEqual(stashRes.rejectedTabIds, [302]);

  const stashRetry = await (
    await bridge._handlePostStash(
      new Request('http://127.0.0.1:47821/api/stash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opId: 'op_stash_1', tabs: [{ tabId: 301, url: 'https://example.org/doc', title: 'Doc' }] }),
      })
    )
  ).json();
  assert.equal(stashRetry.replayedReceipt, true);
  assert.equal(db.listItems({ space: 'inbox' }).length, 1);

  db.close();
});

// ── R02: Profile & Connection Ownership, Epoch Binding, Tree Validation ──────
await test('R02: single-profile ownership, socket/epoch RPC binding, disconnect invalidation, empty/missing-root rejection, large-removal quarantine', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });

  const makeSock = (name) => {
    const sent = [];
    let closed = false;
    let closeCode = null;
    return {
      name,
      sent,
      get closed() { return closed; },
      get closeCode() { return closeCode; },
      sendText(t) { sent.push(JSON.parse(t)); },
      close(code) { closed = true; closeCode = code; },
    };
  };

  const wsA = makeSock('A');
  const wsB = makeSock('B');

  // Connect A and establish profile ownership
  bridge._handleWsOpen(wsA);
  bridge._handleWsMessage(wsA, JSON.stringify({ type: 'hello', version: '0.8.0', profileId: 'prof_A' }));
  assert.equal(db.getSetting('paired_profile_id'), 'prof_A');

  // A pushes snapshot & starts an RPC
  bridge._handleWsMessage(wsA, JSON.stringify({
    type: 'tabs.snapshot',
    windows: [{ id: 1 }],
    groups: [],
    tabs: [{ id: 10, windowId: 1, index: 0, url: 'https://a.example/', title: 'Tab A' }],
  }));
  assert.equal(bridge.getLiveState().tabs.length, 1);

  const rpcPromise = bridge.callExtension('tabs.focus', { tabId: 10 }, 5000);
  const sentRpc = wsA.sent.find((m) => m.type === 'rpc.call');
  assert.ok(sentRpc);

  // Connect B with a different profile: B must be rejected and MUST NOT complete A's RPC or overwrite A's tabs!
  bridge._handleWsOpen(wsB);
  bridge._handleWsMessage(wsB, JSON.stringify({ type: 'hello', version: '0.8.0', profileId: 'prof_B' }));
  assert.equal(wsB.closed, true);
  assert.equal(wsB.closeCode, 4009);
  assert.equal(bridge.pendingProfileConflict?.incomingProfileId, 'prof_B');

  // Even if B tries to spoof rpc.result or tabs.snapshot, both are ignored!
  bridge._handleWsMessage(wsB, JSON.stringify({ type: 'rpc.result', id: sentRpc.id, ok: true, result: { spoofed: true } }));
  bridge._handleWsMessage(wsB, JSON.stringify({
    type: 'tabs.snapshot',
    windows: [{ id: 2 }],
    groups: [],
    tabs: [{ id: 99, windowId: 2, index: 0, url: 'https://b.example/', title: 'Tab B' }],
  }));
  assert.equal(bridge.getLiveState().tabs[0].url, 'https://a.example/');

  // A completes its own RPC cleanly
  bridge._handleWsMessage(wsA, JSON.stringify({ type: 'rpc.result', id: sentRpc.id, ok: true, result: { ok: true } }));
  const rpcRes = await rpcPromise;
  assert.equal(rpcRes.ok, true);

  // Disconnect A: pending RPCs reject immediately & live tabs are invalidated!
  const rpc2 = bridge.callExtension('tabs.requestSnapshot', {}, 5000);
  bridge._handleWsClose(wsA);
  await assert.rejects(rpc2, /closed/i);
  assert.equal(bridge.getLiveState().connected, false);
  assert.equal(bridge.getLiveState().tabs.length, 0);

  // Tree validation: empty tree and missing-root tree are rejected without pruning!
  const validTree = [{
    id: '0',
    children: [{
      id: '1',
      title: 'Bookmarks Bar',
      children: Array.from({ length: 12 }, (_, i) => ({
        id: String(100 + i),
        parentId: '1',
        title: `Bookmark ${i}`,
        url: `https://example.org/b/${i}`,
      })),
    }],
  }];
  const okSync = db.syncChromeBookmarkTree(validTree);
  assert.equal(okSync.ok, true);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 12);

  const emptySync = db.syncChromeBookmarkTree([]);
  assert.equal(emptySync.ok, false);
  assert.equal(emptySync.rejected, true);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 12);

  const missingRootSync = db.syncChromeBookmarkTree([{ id: '999', title: 'Not Root', children: [] }]);
  assert.equal(missingRootSync.ok, false);
  assert.equal(missingRootSync.rejected, true);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 12);

  // Unexpected large removal (>50% of 12 bookmarks) is quarantined until confirmed!
  const tinyTree = [{ id: '0', children: [{ id: '1', title: 'Bookmarks Bar', children: [{ id: '100', parentId: '1', title: 'Bookmark 0', url: 'https://example.org/b/0' }] }] }];
  const qRes = db.syncChromeBookmarkTree(tinyTree);
  assert.equal(qRes.ok, false);
  assert.equal(qRes.quarantined, true);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 12);

  // Single verified deletion on A reconciles normally!
  const elevenTree = [{
    id: '0',
    children: [{
      id: '1',
      title: 'Bookmarks Bar',
      children: validTree[0].children[0].children.slice(0, 11),
    }],
  }];
  const delOne = db.syncChromeBookmarkTree(elevenTree);
  assert.equal(delOne.ok, true);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 11);

  db.close();
});

// ── R03: Offline Create Folder -> Child -> Rename -> Reconnect Twice ─────────
await test('R03: offline create folder -> child -> rename -> reconnect twice keeps single local ID, notes, tags, watch, and handles offline delete & equal-URL bookmarks', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });

  // Seed Chrome Bookmarks Bar (id '1')
  db.syncChromeBookmarkTree([{ id: '0', children: [{ id: '1', title: 'Bookmarks Bar', children: [] }] }]);
  const barFolder = db.getFolderByChromeId('1');

  // Offline create folder -> child bookmark with note, tag, watch -> rename folder offline
  const fld = db.createBookmarkFolderAtomic({ name: 'Draft Folder', parentId: barFolder.id, enqueue: true });
  const child = db.createBookmarkItemAtomic({
    url: 'https://example.org/chip',
    title: 'MOSFET App Note',
    folderId: fld.id,
    note: 'Important thermal calc',
    enqueue: true,
  });
  db.setItemTags(child.id, ['power']);
  db.upsertWatchConfig(child.id, { intervalMin: 30 });

  // Rename folder offline (coalesces into pending create!)
  db.renameFolder(fld.id, 'Power Docs');
  db.coalescePendingCreate({ entityType: 'folder', localId: fld.id, title: 'Power Docs' });

  // Also create & delete another offline bookmark before reconnect -> its queued create must be cancelled!
  const tempChild = db.createBookmarkItemAtomic({
    url: 'https://example.org/temp',
    title: 'Temp',
    folderId: fld.id,
    enqueue: true,
  });
  db.deleteItem(tempChild.id);

  // Simulate Chrome reconnect
  const chromeNodes = [{ id: '0', children: [{ id: '1', title: 'Bookmarks Bar', children: [] }] }];
  let nextChromeId = 500;
  const createdCalls = [];
  attachTestProfile(bridge, 'prof_r03');
  bridge.callExtension = async (action, payload) => {
    if (action === 'bookmarks.create') {
      const cid = String(nextChromeId++);
      createdCalls.push({ cid, ...payload });
      const node = payload.url
        ? { id: cid, parentId: payload.parentId, title: payload.title, url: payload.url }
        : { id: cid, parentId: payload.parentId, title: payload.title, children: [] };
      const attach = (list) => {
        for (const n of list) {
          if (n.id === payload.parentId) { n.children.push(node); return true; }
          if (n.children && attach(n.children)) return true;
        }
        return false;
      };
      attach(chromeNodes);
      return node;
    }
    if (action === 'bookmarks.getTree') return chromeNodes;
    return { ok: true };
  };

  // Reconnect #1 and Reconnect #2
  await bridge.syncBookmarksFull();
  await bridge.syncBookmarksFull();

  // Only 2 creates sent (folder + child; deleted tempChild was cancelled!)
  assert.equal(createdCalls.length, 2);
  assert.equal(createdCalls[0].title, 'Power Docs');
  assert.equal(createdCalls[1].parentId, createdCalls[0].cid, 'Child must be placed inside synced parent folder, NOT Bar 1');

  // Assert exact original local ID, note, tags, and watch survive intact with zero duplicates!
  const allBmks = db.listItems({ space: 'bookmark' });
  assert.equal(allBmks.length, 1);
  assert.equal(allBmks[0].id, child.id);
  assert.equal(allBmks[0].chrome_bookmark_id, createdCalls[1].cid);
  assert.equal(allBmks[0].note, 'Important thermal calc');
  assert.deepEqual(allBmks[0].tags.map((t) => t.name), ['power']);
  assert.ok(db.getWatchConfig(child.id));

  // Two intentional equal-URL bookmarks stay distinct!
  chromeNodes[0].children[0].children.push({
    id: '900',
    parentId: '1',
    title: 'Second Equal-URL Copy',
    url: 'https://example.org/chip',
  });
  db.syncChromeBookmarkTree(chromeNodes);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 2);

  db.close();
});

// ── R04: Retry Queue Serialization, Timeout Preservation, Uncertain Create ───
await test('R04: concurrent flushes serialize, timeout preserves queue, uncertain create reconciles without duplication, definitive rejection stays visible', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'prof_r03');

  // 1. Timeout must NOT delete sync_queue op!
  const item = db.createBookmarkItemAtomic({
    url: 'https://example.org/retry',
    title: 'Retry Me',
    folderId: null,
    enqueue: true,
  });
  bridge.callExtension = async () => { throw new Error('Extension command timed out: bookmarks.create'); };
  await bridge.flushBookmarkSyncQueue();
  const remainingAfterTimeout = db.listSyncOps({ includeFailed: true });
  assert.equal(remainingAfterTimeout.length, 1);
  assert.equal(remainingAfterTimeout[0].status, 'uncertain');

  // 2. Delayed success reconciliation: Chrome already created it, so next flush binds ID without creating a 2nd copy!
  let createAttempts = 0;
  bridge.callExtension = async (action) => {
    if (action === 'bookmarks.getTree') {
      return [{
        id: '0',
        children: [{
          id: '1',
          title: 'Bookmarks Bar',
          children: [{ id: '777', parentId: '1', title: 'Retry Me', url: 'https://example.org/retry' }],
        }],
      }];
    }
    if (action === 'bookmarks.create') {
      createAttempts++;
      return { id: '778' };
    }
    return { ok: true };
  };

  // Fire two simultaneous flushes — serialization ensures zero duplicate calls!
  await Promise.all([bridge.flushBookmarkSyncQueue(), bridge.flushBookmarkSyncQueue()]);
  assert.equal(createAttempts, 0, 'Uncertain create should bind existing node 777 without duplicating');
  assert.equal(db.getItem(item.id).chrome_bookmark_id, '777');
  assert.equal(db.listSyncOps({ includeFailed: true }).length, 0);

  // 3. Definitive Chrome rejection is marked 'failed' (preserved visibly, not silently dropped!)
  db.enqueueSyncOp('bookmarks.move', { id: '999999', parentId: '1' }, { entityType: 'item', localId: item.id });
  bridge.callExtension = async () => { throw new Error("Can't find bookmark for id."); };
  const rejRes = await bridge.flushBookmarkSyncQueue();
  assert.equal(rejRes.failed, 1);
  const failedOps = db.listSyncOps({ includeFailed: true }).filter((o) => o.status === 'failed');
  assert.equal(failedOps.length, 1);
  assert.match(failedOps[0].lastError, /Can't find bookmark/);

  db.close();
});

// ── R05: Non-Destructive Stash Preserves Exact URLs & Multiplicity ───────────
await test('R05: /a vs /a/, ?x=1&x=2 vs ?x=2&x=1, and duplicate URLs are preserved without silent overwrite', async () => {
  const db = new ChromeBandDB(':memory:');
  const base = 'https://example.org/a';
  const urls = [base, base + '/', base + '?x=1&x=2', base + '?x=2&x=1', base];
  for (const u of urls) {
    const res = db.stashTab({ url: u });
    assert.equal(res.deduplicated, false, `Should not destructively overwrite ${u}`);
  }
  assert.equal(db.listItems({ space: 'inbox' }).length, 5);
  assert.notEqual(canonicalizeUrl(base + '?x=1&x=2'), canonicalizeUrl(base + '?x=2&x=1'));

  // Auto-sweep reports actual closed count (0 when Chrome close fails!)
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'prof_r03');
  bridge._updateLiveTabs({
    windows: [{ id: 1 }],
    groups: [],
    tabs: [
      { id: 1, windowId: 1, index: 0, url: 'https://stale.example/1', title: 'Stale', active: false, pinned: false, lastAccessed: Date.now() - 48 * 3600000 },
    ],
  });
  bridge.callExtension = async () => { throw new Error('Chrome removal failed'); };
  const scanner = new UrlScanner({ db, bridge });
  const sweepRes = await scanner.runAutoSweepNow();
  assert.equal(sweepRes.stashed, 1);
  assert.equal(sweepRes.swept, 0, 'Must report 0 swept when tab close failed');
  assert.equal(sweepRes.failed, 1);

  db.close();
});

// ── R06: Reader Refresh Does Not Consume Watch Changes ───────────────────────
await test('R06: scan A -> reader capture B (x5) -> watch B -> watch B fires exactly 1 watch alert and preserves independent Reader history', async () => {
  const db = new ChromeBandDB(':memory:');
  const scanner = new UrlScanner({ db });
  const { item } = db.stashTab({ url: 'https://example.org/watch-test', title: 'Article' });
  db.upsertWatchConfig(item.id, { intervalMin: 15, fetchMode: 'auto' });

  let bodyText = 'Version A initial technical article content with enough text.';
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(`<html><body><main><p>${bodyText}</p></main></body></html>`, {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });

  try {
    // Scan A establishes watch baseline
    const r1 = await scanner.scanItem(item.id);
    assert.equal(r1.baseline, true);

    // Page changes to B; user refreshes Offline Reader 5 times first!
    bodyText = 'Version B updated technical article content with new price $49.';
    for (let i = 0; i < 5; i++) {
      await scanner.captureOfflineSnapshot(item.id);
    }

    // Watch scan B MUST STILL DETECT THE CHANGE!
    const r2 = await scanner.scanItem(item.id);
    assert.equal(r2.changed, true, 'Reader capture must NOT consume watch change');

    // Second watch scan B must NOT fire again
    const r3 = await scanner.scanItem(item.id);
    assert.equal(r3.changed, false);

    // Changing CSS selector resets only this item's watch baseline cleanly
    db.upsertWatchConfig(item.id, { intervalMin: 15, fetchMode: 'selector', cssSelector: '#price' });
    assert.equal(db.getWatchBaseline(item.id), null);
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

// ── R07: Fair Health Rotation & Zero Interference with Due Watches ───────────
await test('R07: health checks visit all 7 URLs across 3 rounds of 3 and leave due watches due', async () => {
  const db = new ChromeBandDB(':memory:');
  const scanner = new UrlScanner({ db });
  const visited = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    visited.push(String(u));
    return new Response('ok', { status: 200 });
  };

  try {
    for (let i = 0; i < 7; i++) {
      const { item } = db.stashTab({ url: `https://example.org/h/${i}`, title: `Link ${i}` });
      db.upsertWatchConfig(item.id, { intervalMin: 5 });
    }
    assert.equal(db.listDueWatches(Date.now()).length, 7);

    // 3 rounds of 3 checks = 9 checks must visit ALL 7 distinct URLs!
    for (let r = 0; r < 3; r++) {
      await scanner.runHealthAuditBatch(3);
    }
    assert.equal(new Set(visited).size, 7, `Expected all 7 URLs visited, got ${new Set(visited).size}`);

    // All 7 watches must STILL be due (health check must NOT touch watch_configs.last_checked_at!)
    assert.equal(db.listDueWatches(Date.now()).length, 7);
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

// ── R09: Scanner Throughput (60 due watches) + Bounded Body Limit ────────────
await test('R09: scanner processes 60 due watches in one pass and rejects oversized responses', async () => {
  const db = new ChromeBandDB(':memory:');
  const scanner = new UrlScanner({ db });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    if (String(u).includes('huge')) {
      return new Response('x'.repeat(3 * 1024 * 1024), {
        status: 200,
        headers: { 'content-type': 'text/html', 'content-length': String(3 * 1024 * 1024) },
      });
    }
    return new Response('<html><body><p>Normal concise page text for watch.</p></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };

  try {
    for (let i = 0; i < 60; i++) {
      const { item } = db.stashTab({ url: `https://host${i % 10}.example.org/p/${i}`, title: `Watch ${i}` });
      db.upsertWatchConfig(item.id, { intervalMin: 5 });
    }
    const res = await scanner.scanDueWatches(60);
    assert.equal(res.scanned, 60, 'All 60 due watches should complete in bounded work queue');
    assert.equal(db.getWatchBacklogStats(Date.now()).overdueCount, 0);

    // Oversized body rejected cleanly
    const { item: huge } = db.stashTab({ url: 'https://huge.example.org/big', title: 'Huge' });
    db.upsertWatchConfig(huge.id, { intervalMin: 5 });
    const hugeRes = await scanner.scanItem(huge.id);
    assert.match(hugeRes.error || '', /limit/i);
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

// ── R11: Recovery Signature Tracks Pins & Distinct Same-Color Groups ─────────
await test('R11: pin-only change creates new recovery snapshot, unchanged repeat suppresses, distinct unnamed groups keep separate group_key', async () => {
  const db = new ChromeBandDB(':memory:');
  const url = 'https://example.org/tab';
  const s1 = db.createSession({
    name: 'Auto',
    isAutoRecovery: true,
    tabs: [
      { windowKey: 'win_1', url, pinned: false, groupKey: 'grp_1_10', groupTitle: '', groupColor: 'blue' },
      { windowKey: 'win_1', url, pinned: false, groupKey: 'grp_1_20', groupTitle: '', groupColor: 'blue' },
    ],
  });
  assert.ok(s1);
  assert.equal(s1.tabs[0].group_key, 'grp_1_10');
  assert.equal(s1.tabs[1].group_key, 'grp_1_20');

  // Unchanged repeat MUST be suppressed
  const sRepeat = db.createSession({
    name: 'Auto',
    isAutoRecovery: true,
    tabs: [
      { windowKey: 'win_1', url, pinned: false, groupKey: 'grp_1_10', groupTitle: '', groupColor: 'blue' },
      { windowKey: 'win_1', url, pinned: false, groupKey: 'grp_1_20', groupTitle: '', groupColor: 'blue' },
    ],
  });
  assert.equal(sRepeat, null);

  // Pin-only change MUST create a new recovery snapshot!
  const sPinned = db.createSession({
    name: 'Auto',
    isAutoRecovery: true,
    tabs: [
      { windowKey: 'win_1', url, pinned: true, groupKey: 'grp_1_10', groupTitle: '', groupColor: 'blue' },
      { windowKey: 'win_1', url, pinned: false, groupKey: 'grp_1_20', groupTitle: '', groupColor: 'blue' },
    ],
  });
  assert.ok(sPinned);
  db.close();
});

// ── R12: Privacy — Zero Google Requests Without Opt-In, Zero Private/Offline ─
await test('R12: private hostnames & offline mode make zero external requests, and Google favicon is never called by default', async () => {
  const db = new ChromeBandDB(':memory:');
  const cache = new FaviconCache('/tmp/cb-test-favicons', { db });
  const fetchedUrls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    fetchedUrls.push(String(u));
    return new Response(null, { status: 404 });
  };

  try {
    assert.equal(isPrivateHostname('localhost'), true);
    assert.equal(isPrivateHostname('intranet.local'), true);
    assert.equal(isPrivateHostname('192.168.1.50'), true);
    assert.equal(isPrivateHostname('nas'), true);
    assert.equal(isPrivateHostname('example.org'), false);

    // Private host -> 0 requests
    await cache.getIconResponse('printer.local');
    await cache.getIconResponse('10.0.0.5');
    assert.equal(fetchedUrls.length, 0);

    // Public host with default settings -> ONLY direct origin, NEVER google.com!
    await cache.getIconResponse('example.org');
    assert.equal(fetchedUrls.length, 1);
    assert.equal(fetchedUrls[0], 'https://example.org/favicon.ico');

    // Offline mode -> 0 requests even for a new public domain!
    fetchedUrls.length = 0;
    db.setSetting('offline_no_background_network', 'true');
    await cache.getIconResponse('another.org');
    assert.equal(fetchedUrls.length, 0);
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

// ── R13: Launch Policy Enforcement ───────────────────────────────────────────
await test('R13: classifyLaunchUrl separates HTTP(S), Chrome-internal, and blocked schemes', async () => {
  assert.equal(classifyLaunchUrl('https://example.org/x').canShellOpen, true);
  assert.equal(classifyLaunchUrl('http://localhost:8080/').canShellOpen, true);
  assert.equal(classifyLaunchUrl('chrome://extensions').canShellOpen, false);
  assert.equal(classifyLaunchUrl('chrome://extensions').canChromeOpen, true);
  assert.equal(classifyLaunchUrl('file:///C:/Windows/win.ini').ok, false);
  assert.equal(classifyLaunchUrl('javascript:alert(1)').ok, false);
  assert.equal(classifyLaunchUrl('not a url').ok, false);
  assert.equal(isStorableUrl('about:blank'), false);
});

// ── R16: Session Summaries Read Zero session_tabs ────────────────────────────
await test('R16: listSessionSummaries avoids reading historical session_tabs', async () => {
  const db = new ChromeBandDB(':memory:');
  db.createSession({
    name: 'Big Session',
    tabs: Array.from({ length: 50 }, (_, i) => ({ url: `https://example.org/${i}`, title: `T${i}` })),
  });
  const summaries = db.listSessionSummaries();
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].tab_count, 50);
  assert.equal(summaries[0].tabs, null);

  const details = db.getSession(summaries[0].id);
  assert.equal(details.tabs.length, 50);
  db.close();
});

// ── R17: Live Semantic Cache Anti-Thrash (500 Tabs x 3 Passes) ───────────────
await test('R17: live semantic cache stabilizes 500 tabs across 3 passes with zero thrashing & deduplicates batch keys', async () => {
  const sem = new SemanticEngine({});
  sem.enabled = true;
  sem.status = 'ready';
  sem.worker = {};
  let workerInputCount = 0;
  sem._callWorker = async (_type, payload) => {
    workerInputCount += payload.texts.length;
    return {
      buffers: payload.texts.map(() => new Float32Array(4).buffer),
    };
  };

  // 500 tabs including duplicates
  const tabs = Array.from({ length: 500 }, (_, i) => ({
    id: i + 1,
    windowId: 1,
    index: i,
    url: `https://site.example.org/page/${i % 450}`,
    title: `Page ${i % 450}`,
    active: i === 0,
    pinned: i < 5,
    lastAccessed: 1000000 - i,
  }));

  await sem.embedLiveTabs(tabs);
  const firstPassInputs = workerInputCount;
  assert.ok(firstPassInputs <= 200, `Working set capped at 200, got ${firstPassInputs}`);

  // Passes 2 & 3 over identical 500 tabs must make ZERO new worker calls (no eviction thrash!)
  await sem.embedLiveTabs(tabs);
  await sem.embedLiveTabs(tabs);
  assert.equal(workerInputCount, firstPassInputs, 'Passes 2 and 3 must not re-embed evicted active tabs');
});

// ── R18: UTF-8 Clean Source Check (Zero Replacement Glyphs) ──────────────────
await test('R18: zero UTF-8 replacement characters (U+FFFD) across all first-party source files', async () => {
  const bad = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!['node_modules', 'dist', 'ai', 'ort', 'models'].includes(ent.name)) walk(full);
      } else if (/\.(js|mjs|html|css|json)$/.test(ent.name)) {
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes('\uFFFD')) bad.push(full);
      }
    }
  };
  walk(path.join(repoRoot, 'app', 'src'));
  walk(extDir);
  assert.deepEqual(bad, [], `Found replacement characters in: ${bad.join(', ')}`);
});

// ═════════════════════════════════════════════════════════════════════════════
// Second Review (v2) Regression Tests: C01, H01-H07, M01-M07 + Appendix A Probes
// ═════════════════════════════════════════════════════════════════════════════

// ── C01: Cross-Profile Isolation & Anonymous Hello Rejection ─────────────────
await test('C01: blocks cross-profile command replay, rejects anonymous hello, and namespaces/archives profile mirrors', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });
  const attach = (profileId) => {
    const ws = { closeCode: null, closed: false, sendText() {}, close(c) { this.closed = true; this.closeCode = c; } };
    bridge._handleWsOpen(ws);
    bridge._handleWsMessage(ws, JSON.stringify({ type: 'hello', profileId }));
    return ws;
  };

  attach('A');
  const treeA = [{ id: '0', children: [{ id: '1', parentId: '0', title: 'Bar', children: [{ id: '10', parentId: '1', url: 'https://a.example/', title: 'A-Link' }] }] }];
  assert.equal(db.syncChromeBookmarkTree(treeA, { ownerProfileId: 'A' }).ok, true);
  const itemA = db.listItems({ space: 'bookmark' })[0];
  db.updateItem(itemA.id, { note: 'Profile A private note' });

  // Enqueue destructive op owned by A
  db.enqueueSyncOp('bookmarks.removeTree', { id: '42' }, { ownerProfileId: 'A' });

  // Refuses profile switch while unresolved sync ops exist unless forceDiscardPending is explicit!
  assert.throws(() => bridge.confirmProfileReplacement('B'), /unresolved bookmark sync/i);

  // Explicit forced switch archives A's mirror, discards A's pending ops, and sends ZERO of A's commands to B!
  bridge.confirmProfileReplacement('B', { forceDiscardPending: true });
  attach('B');
  const sentToB = [];
  bridge.callExtension = async (op, arg) => {
    sentToB.push({ profile: bridge.activeProfileId, op, arg });
    return null;
  };
  await bridge.flushBookmarkSyncQueue();
  assert.equal(sentToB.length, 0, 'Profile B must NEVER receive Profile A queued commands');
  assert.equal(db.listItems({ space: 'bookmark' }).length, 0, 'Profile A mirror must be archived on switch to B');

  // Anonymous hello (missing profileId) must be rejected and leave bridge inactive!
  bridge.disconnectAll();
  const anonWs = { closeCode: null, closed: false, sendText() {}, close(c) { this.closed = true; this.closeCode = c; } };
  bridge._handleWsOpen(anonWs);
  bridge._handleWsMessage(anonWs, JSON.stringify({ type: 'hello' }));
  assert.equal(anonWs.closed, true);
  assert.equal(anonWs.closeCode, 4008);
  assert.equal(bridge.isConnected(), false);
  assert.equal(bridge.activeProfileId, null);

  // Switching back to A restores A's archived mirror including private notes!
  bridge.confirmProfileReplacement('A');
  const restoredA = db.listItems({ space: 'bookmark' });
  assert.equal(restoredA.length, 1);
  assert.equal(restoredA[0].note, 'Profile A private note');

  db.close();
});

// ── H01: Partial Tree Rejection, Small-Size Quarantine, Hash-Bound Approval ──
await test('H01: rejects partial folder fragments, quarantines empty wipes and small >50% losses, binds approval to deletionHash, and writes reversible backup', async () => {
  const db = new ChromeBandDB(':memory:');
  const fullTree = [{
    id: '0',
    children: [{
      id: '1',
      parentId: '0',
      title: 'Bookmarks Bar',
      children: [{ id: '10', parentId: '1', url: 'https://example.org/a', title: 'Only Bookmark' }],
    }],
  }];
  assert.equal(db.syncChromeBookmarkTree(fullTree).ok, true);
  const bmk = db.listItems({ space: 'bookmark' })[0];
  db.updateItem(bmk.id, { note: 'Keep me safe' });

  // Appendix A probe: partial fragment [{ id: '1' }] MUST be rejected without deleting anything!
  const partial1 = db.syncChromeBookmarkTree([{ id: '1' }]);
  assert.equal(partial1.ok, false);
  assert.equal(partial1.rejected, true);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 1);

  // Folder missing explicit children array under root '0' MUST also be rejected!
  const partial2 = db.syncChromeBookmarkTree([{ id: '0', children: [{ id: '1', parentId: '0', title: 'Bar' }] }]);
  assert.equal(partial2.ok, false);
  assert.equal(partial2.rejected, true);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 1);

  // Empty wipe on collection size 1 (1 -> 0) MUST quarantine (not silently wipe!)
  const emptyValidTree = [{ id: '0', children: [{ id: '1', parentId: '0', title: 'Bookmarks Bar', children: [] }] }];
  const wipeQ = db.syncChromeBookmarkTree(emptyValidTree);
  assert.equal(wipeQ.ok, false);
  assert.equal(wipeQ.quarantined, true);
  assert.ok(wipeQ.deletionHash);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 1);

  // Wrong approval token MUST NOT approve quarantine!
  const wrongToken = db.syncChromeBookmarkTree(emptyValidTree, { allowLargeRemoval: true, approvalToken: 'wrong_hash' });
  assert.equal(wrongToken.ok, false);
  assert.equal(wrongToken.quarantined, true);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 1);

  // Exact deletionHash approves removal AND writes a reversible annotation backup!
  const approved = db.syncChromeBookmarkTree(emptyValidTree, {
    allowLargeRemoval: true,
    approvalToken: wipeQ.deletionHash,
  });
  assert.equal(approved.ok, true);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 0);
  const backups = db._all('SELECT * FROM bookmark_prune_backups');
  assert.equal(backups.length, 1);
  assert.match(backups[0].backup_json, /Keep me safe/);

  // Collection size 9 losing 5 items (>50%) MUST ALSO quarantine!
  const nineTree = [{
    id: '0',
    children: [{
      id: '1',
      parentId: '0',
      title: 'Bar',
      children: Array.from({ length: 9 }, (_, i) => ({
        id: String(200 + i),
        parentId: '1',
        url: `https://example.org/n/${i}`,
        title: `N${i}`,
      })),
    }],
  }];
  assert.equal(db.syncChromeBookmarkTree(nineTree).ok, true);
  const fourTree = [{
    id: '0',
    children: [{ id: '1', parentId: '0', title: 'Bar', children: nineTree[0].children[0].children.slice(0, 4) }],
  }];
  const nineQ = db.syncChromeBookmarkTree(fourTree);
  assert.equal(nineQ.ok, false);
  assert.equal(nineQ.quarantined, true);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 9);

  db.close();
});

// ── H02: Lost-Reply Uncertain Create Reconciliation & Retry Preservation ─────
await test('H02: reconciles uncertain create before tree import with single identity, single tree read, and retryFailedSyncOps preserves uncertain', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'A');

  const url = 'https://example.org/a';
  const tree = [{ id: '0', children: [{ id: '1', parentId: '0', title: 'Bar', children: [{ id: '10', parentId: '1', url, title: 't' }] }] }];
  const created = db.createBookmarkItemAtomic({ title: 't', url, enqueue: true });

  // Appendix A probe: bookmarks.create times out even though Chrome actually created node '10'
  let calls = [];
  bridge.callExtension = async (op) => {
    calls.push(op);
    if (op === 'bookmarks.create') throw new Error('timeout');
    return tree;
  };
  await bridge.syncBookmarksFull();

  // Reconciled immediately to node '10' on original local identity with ZERO duplicates!
  const itemsAfterFirst = db.listItems({ space: 'bookmark' });
  assert.equal(itemsAfterFirst.length, 1);
  assert.equal(itemsAfterFirst[0].id, created.id);
  assert.equal(itemsAfterFirst[0].chrome_bookmark_id, '10');
  assert.equal(db.listSyncOps({ includeFailed: true }).length, 0);
  // Single tree read (no redundant bookmarks.getTree!)
  assert.equal(calls.filter((c) => c === 'bookmarks.getTree').length, 1);

  // Follow-up flush issues ZERO second bookmarks.create calls!
  calls = [];
  bridge.callExtension = async (op) => {
    calls.push(op);
    if (op === 'bookmarks.create') return { id: '11' };
    return tree;
  };
  await bridge.flushBookmarkSyncQueue();
  assert.equal(calls.filter((c) => c === 'bookmarks.create').length, 0);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 1);

  // Appendix A probe: retryFailedSyncOps MUST NOT reset 'uncertain' ops back to 'pending'!
  db.enqueueSyncOp('bookmarks.create', { url, title: 'u' }, { status: 'uncertain', entityType: 'item', localId: 'loc_u' });
  db.enqueueSyncOp('bookmarks.move', { id: '10', parentId: '1' }, { status: 'failed', entityType: 'item', localId: created.id });
  db.retryFailedSyncOps();
  const ops = db.listSyncOps({ includeFailed: true });
  assert.equal(ops.find((o) => o.localId === 'loc_u').status, 'uncertain');
  assert.equal(ops.find((o) => o.op === 'bookmarks.move').status, 'pending');

  // Ambiguous uncertain create (2 matching nodes in Chrome) moves to 'review' instead of guessing!
  const ambigItem = db.createBookmarkItemAtomic({ title: 'Dup', url: 'https://example.org/dup', enqueue: true });
  const ambigOp = db.listSyncOps({ includeFailed: true }).find((o) => o.localId === ambigItem.id);
  db.markSyncOpStatus(ambigOp.id, { status: 'uncertain', lastError: 'timeout' });
  bridge.callExtension = async (op) => {
    if (op === 'bookmarks.getTree') {
      return [{
        id: '0',
        children: [{
          id: '1',
          parentId: '0',
          title: 'Bar',
          children: [
            { id: '10', parentId: '1', url, title: 't' },
            { id: '20', parentId: '1', url: 'https://example.org/dup', title: 'Dup' },
            { id: '21', parentId: '1', url: 'https://example.org/dup', title: 'Dup' },
          ],
        }],
      }];
    }
    return { ok: true };
  };
  await bridge.flushBookmarkSyncQueue();
  const afterAmbig = db.listSyncOps({ includeFailed: true }).find((o) => o.id === ambigOp.id);
  assert.equal(afterAmbig.status, 'review');

  db.close();
});

// ── H03: In-Flight Delete Compensating Remove & In-Flight Rename Follow-Up ───
await test('H03: in-flight delete emits compensating Chrome remove without resurrection, and in-flight rename emits follow-up update', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'A');

  // 1. Appendix A probe: local delete during in-flight bookmarks.create!
  const delItem = db.createBookmarkItemAtomic({ url: 'https://example.org/a', title: 'initial', enqueue: true });
  const remoteCalls = [];
  bridge.callExtension = async (op, arg) => {
    remoteCalls.push({ op, arg });
    if (op === 'bookmarks.create') {
      db.deleteItem(delItem.id); // User deletes locally while create is in flight!
      return { id: '10' };
    }
    if (op === 'bookmarks.remove') return { removed: true };
    return [{ id: '0', children: [{ id: '1', parentId: '0', title: 'Bar', children: [] }] }];
  };
  await bridge.flushBookmarkSyncQueue();
  assert.equal(db.listItems({ space: 'bookmark' }).length, 0, 'Deleted item must NOT resurrect');
  assert.equal(remoteCalls.some((c) => c.op === 'bookmarks.remove' && c.arg?.id === '10'), true, 'Must emit compensating bookmarks.remove for 10');
  assert.equal(db.listSyncOps({ includeFailed: true }).length, 0);

  // 2. Local rename during in-flight bookmarks.create triggers follow-up bookmarks.update!
  const renItem = db.createBookmarkItemAtomic({ url: 'https://example.org/b', title: 'Before', enqueue: true });
  const renCalls = [];
  bridge.callExtension = async (op, arg) => {
    renCalls.push({ op, arg });
    if (op === 'bookmarks.create') {
      db.updateBookmarkAtomicWithSync(renItem.id, { title: 'After Rename' });
      return { id: '25' };
    }
    return { id: '25', title: arg?.title };
  };
  await bridge.flushBookmarkSyncQueue();
  assert.equal(db.getItem(renItem.id).chrome_bookmark_id, '25');
  assert.equal(db.getItem(renItem.id).title, 'After Rename');
  assert.equal(
    renCalls.some((c) => c.op === 'bookmarks.update' && c.arg?.id === '25' && c.arg?.title === 'After Rename'),
    true,
    'Must send follow-up bookmarks.update with renamed title'
  );

  db.close();
});

// ── H04: Centralized Offline-Mode Zero-Network Enforcement ───────────────────
await test('H04: offline mode blocks automatic stash capture and background reader fetches centrally', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'A');
  db.setSetting('offline_no_background_network', 'true');

  let hits = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    hits++;
    return new Response('<html><body><p>Example text content in offline mode</p></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };

  try {
    const scanner = new UrlScanner({ db });
    let done = null;
    // Appendix A probe: even when wired directly to onItemsStashed, scanner enforces offline policy centrally!
    bridge.onItemsStashed = (items) => {
      done = scanner.captureOfflineSnapshot(items[0].id);
    };
    bridge._ingestStashedTabs({ url: 'https://example.org/offline-test', title: 'Offline Test' });
    const res = await done;
    assert.equal(hits, 0, 'Offline mode must make ZERO automatic network requests');
    assert.equal(res.skippedOffline, true);
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

// ── H05: URL Revision Invalidation & Stale Async Guard ───────────────────────
await test('H05: editing URL increments url_revision, clears derived summary & auto-feed, hides old snapshots, scans new URL, and rejects stale writes', async () => {
  const db = new ChromeBandDB(':memory:');
  const url = 'https://example.org/a';
  const id = db.stashTab({ url, title: 'old', summary: 'old summary' }).item.id;
  db.upsertWatchConfig(id, { enabled: true, fetchMode: 'auto', feedUrl: 'https://example.org/old-feed' });
  db.saveSnapshot(id, { contentHash: 'a', extractedText: 'old snapshot' });

  // Appendix A probe: update URL to new resource
  const updated = db.updateItem(id, { url: 'https://example.net/new' });
  assert.equal(updated.url_revision, 2);
  assert.equal(db.getItem(id).summary, '');
  assert.equal(db.getLatestSnapshot(id), null, 'Old snapshot must not appear as current for new URL revision');
  assert.equal(db.listSnapshots(id, 5, { allRevisions: true }).length, 1, 'Prior snapshot remains archived under old revision');

  // Stale async summary write for old url_revision MUST be rejected!
  const staleSum = db.setItemSummary(id, 'stale old summary', { expectedUrlRevision: 1 });
  assert.equal(staleSum, null);
  assert.equal(db.getItem(id).summary, '');

  const hits = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    hits.push(String(u));
    return new Response('<html><body><main><p>Fresh content at example.net/new</p></main></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };
  try {
    await new UrlScanner({ db }).scanItem(id);
    assert.deepEqual(hits, ['https://example.net/new'], 'Scanner must fetch the new URL, never the stale auto-discovered old-feed');
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

// ── H07 & M05: Strict Selector Mode, Config Key SourceType, Exact UTF-8 Limit
await test('H07 & M05: strict selector miss preserves baseline without fallback, configKey includes sourceType, and readTextBounded enforces exact UTF-8 bytes', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'A');
  const scanner = new UrlScanner({ db, bridge });

  const { item } = db.stashTab({ url: 'https://example.org/spa#/pricing', title: 'Pricing' });
  db.upsertWatchConfig(item.id, { enabled: true, fetchMode: 'selector', cssSelector: '#price' });

  // First scan succeeds and sets baseline
  bridge.callExtension = async () => ({ ok: true, status: 200, text: '$49/mo', via: 'open-tab', selectorMatched: true });
  const r1 = await scanner.scanItem(item.id);
  assert.equal(r1.baseline, true);
  const baselineBefore = db.getWatchBaseline(item.id);
  assert.equal(baselineBefore.extracted_text, '$49/mo');

  // Second scan: selector misses -> MUST NOT fall back to full page or overwrite watch_baselines!
  bridge.callExtension = async () => ({
    ok: false,
    status: 200,
    text: '',
    via: 'open-tab',
    selectorMatched: false,
    error: 'CSS selector "#price" did not match',
  });
  const r2 = await scanner.scanItem(item.id);
  assert.equal(r2.selectorMissing, true);
  assert.match(r2.error, /selector/i);
  assert.equal(db.getWatchBaseline(item.id).extracted_text, '$49/mo');

  // buildWatchConfigKey differentiates sourceType (html vs feed) and url_revision!
  const entry = db.getWatchEntry(item.id);
  assert.notEqual(buildWatchConfigKey(entry, 'html'), buildWatchConfigKey(entry, 'feed'));

  // M05: Non-streaming multibyte UTF-8 text exceeding byte limit MUST throw!
  const fakeNonStreamingRes = {
    headers: { get: () => null },
    body: null,
    text: async () => '€'.repeat(500), // 500 chars, 1500 UTF-8 bytes!
  };
  await assert.rejects(() => readTextBounded(fakeNonStreamingRes, 1000), /exceeded .*limit/i);

  db.close();
});

// ── M02: Receipt Kind & Payload Digest Mismatch Rejection ────────────────────
await test('M02: operation receipts reject cross-kind reuse and mismatched payload digests', async () => {
  const db = new ChromeBandDB(':memory:');
  const r1 = db.stashTabsWithReceipt({
    opId: 'op_shared_1',
    tabs: [{ tabId: 1, url: 'https://example.org/one', title: 'One' }],
  });
  assert.equal(r1.committed, true);

  // Reusing same opId with different URL MUST throw conflict!
  assert.throws(
    () => db.stashTabsWithReceipt({ opId: 'op_shared_1', tabs: [{ tabId: 1, url: 'https://example.org/two', title: 'Two' }] }),
    /different payload/i
  );

  // Reusing same opId on a different endpoint kind (session vs stash) MUST throw conflict!
  assert.throws(
    () => db.createSessionWithReceipt({ opId: 'op_shared_1', name: 'S', tabs: [{ tabId: 1, url: 'https://example.org/one', title: 'One' }] }),
    /reused|kind|stash/i
  );

  db.close();
});

// ── M04: Shared Broken-Link Predicate Across Toolbar & Scanner Filter ────────
await test('M04: health-only broken links preserve independent states and match both toolbar count and Scanner filter', async () => {
  const db = new ChromeBandDB(':memory:');
  const { item } = db.stashTab({ url: 'https://example.org/404-page', title: 'Dead Link' });
  db.recordHealthCheck(item.id, { status: 'error', httpStatus: 404, detail: 'HTTP 404' });

  const entries = db.listScannerEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].watch_status, 'idle');
  assert.equal(entries[0].health_status, 'error');
  assert.equal(isScannerEntryBroken(entries[0]), true);

  const html = renderScannerView(entries, { filter: 'error' });
  assert.match(html, /Dead Link/);
  assert.match(html, /HTTP 404/);

  db.close();
});

// ── M07: Legacy Unbound Create Quarantine & Missing-Parent Refusal ───────────
await test('M07: quarantines legacy unbound creates and refuses silent Bar fallback when local parent folder was deleted', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'A');

  // 1. Legacy unbound bookmarks.create (local_id = '') quarantines to 'review' instead of firing blindly!
  db.enqueueSyncOp('bookmarks.create', { parentId: '1', title: 'Legacy', url: 'https://example.org/legacy' }, { entityType: 'item', localId: '' });
  db._quarantineLegacyAndInterruptedSyncOps();
  const legacyOp = db.listSyncOps({ includeFailed: true })[0];
  assert.equal(legacyOp.status, 'review');

  // 2. Orphan child create whose localParentId folder was deleted MUST move to 'review', NOT create in Bar '1'!
  const child = db.createBookmarkItemAtomic({ url: 'https://example.org/orphan', title: 'Orphan', folderId: null, enqueue: false });
  db.enqueueSyncOp(
    'bookmarks.create',
    { title: 'Orphan', url: 'https://example.org/orphan' },
    { entityType: 'item', localId: child.id, localParentId: 'fld_deleted_missing', ownerProfileId: 'A' }
  );
  let createCalled = false;
  bridge.callExtension = async (op) => {
    if (op === 'bookmarks.create') createCalled = true;
    return { id: '99' };
  };
  await bridge.flushBookmarkSyncQueue();
  assert.equal(createCalled, false, 'Must NOT silently fall back to Bookmarks Bar 1 when localParentId is missing');
  const orphanOp = db.listSyncOps({ includeFailed: true }).find((o) => o.localId === child.id);
  assert.equal(orphanOp.status, 'review');

  db.close();
});

// ── H06, H07, M01: Real extension/background.js Harness Tests ────────────────
await test('H06, H07 & M01: real extension background.js enforces keeper/pendingUrl close guard, exact SPA hash-route + strict selector, and resumable SW-restart session restore with tab groups', async () => {
  const bgSrc = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');
  const sharedSessionStore = {};
  const sharedLocalStore = {};
  let nextTabId = 200;
  let nextWinId = 500;
  let nextGroupId = 900;

  function bootWorker({ tabsMap, windowsSet, failTabUrl = null, scriptResult = null }) {
    const sentMessages = [];
    const groupedCalls = [];
    const groupMeta = new Map();
    const removedTabIds = [];

    const mkListener = () => ({ addListener() {} });
    const fakeChrome = {
      storage: {
        session: {
          get: async (defaults) => ({ ...defaults, ...sharedSessionStore }),
          set: async (obj) => { Object.assign(sharedSessionStore, obj); },
        },
        local: {
          get: async (defaults) => ({ ...defaults, ...sharedLocalStore }),
          set: async (obj) => { Object.assign(sharedLocalStore, obj); },
        },
      },
      action: {
        setBadgeText: async () => {},
        setBadgeTextColor: async () => {},
        setBadgeBackgroundColor: async () => {},
        setTitle: async () => {},
      },
      alarms: { create() {}, onAlarm: mkListener() },
      commands: { onCommand: mkListener() },
      runtime: {
        onInstalled: mkListener(),
        onStartup: mkListener(),
        onMessage: mkListener(),
        getManifest: () => ({ version: '0.8.0' }),
        getURL: (p) => `chrome-extension://test/${p}`,
      },
      bookmarks: {
        onCreated: mkListener(),
        onChanged: mkListener(),
        onMoved: mkListener(),
        onRemoved: mkListener(),
        onChildrenReordered: mkListener(),
        onImportEnded: mkListener(),
      },
      windows: {
        get: async (id) => (windowsSet.has(id) ? { id } : Promise.reject(new Error('No window'))),
        create: async ({ url }) => {
          if (failTabUrl && url === failTabUrl) throw new Error('Simulated window/tab failure');
          const wid = nextWinId++;
          const tid = nextTabId++;
          windowsSet.add(wid);
          const tab = { id: tid, windowId: wid, url, pinned: false };
          tabsMap.set(tid, tab);
          return { id: wid, tabs: [tab] };
        },
        update: async () => ({}),
      },
      tabs: {
        onCreated: mkListener(),
        onUpdated: mkListener(),
        onRemoved: mkListener(),
        onMoved: mkListener(),
        onActivated: mkListener(),
        onAttached: mkListener(),
        onDetached: mkListener(),
        query: async () => Array.from(tabsMap.values()),
        get: async (id) => {
          const t = tabsMap.get(id);
          if (!t) throw new Error('No tab');
          return t;
        },
        create: async ({ windowId, url, pinned }) => {
          if (failTabUrl && url === failTabUrl) throw new Error('Simulated tab create failure');
          const tid = nextTabId++;
          const wid = windowId ?? 500;
          const tab = { id: tid, windowId: wid, url, pinned: !!pinned };
          tabsMap.set(tid, tab);
          return tab;
        },
        update: async (id, patch) => {
          const t = tabsMap.get(id);
          if (t) Object.assign(t, patch);
          return t;
        },
        remove: async (id) => {
          removedTabIds.push(id);
          tabsMap.delete(id);
        },
        group: async ({ groupId, tabIds }) => {
          const gid = groupId ?? nextGroupId++;
          groupedCalls.push({ gid, tabIds: [...tabIds] });
          groupMeta.set(gid, { id: gid, tabIds: [...tabIds] });
          return gid;
        },
      },
      tabGroups: {
        onCreated: mkListener(),
        onUpdated: mkListener(),
        onRemoved: mkListener(),
        get: async (gid) => {
          if (!groupMeta.has(gid)) throw new Error('No group');
          return groupMeta.get(gid);
        },
        update: async (gid, patch) => {
          const cur = groupMeta.get(gid) || { id: gid };
          groupMeta.set(gid, { ...cur, ...patch });
          return groupMeta.get(gid);
        },
      },
      scripting: {
        executeScript: async () => [{ result: scriptResult }],
      },
    };

    const sandbox = {
      chrome: fakeChrome,
      console,
      URL,
      Set,
      Map,
      TextDecoder,
      TextEncoder,
      Uint8Array,
      AbortController,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      crypto: globalThis.crypto,
      fetch: async () => new Response('<html><body><p>fallback</p></body></html>', { status: 200 }),
      WebSocket: class FakeWS { constructor() { this.readyState = 3; } close() {} send() {} },
    };
    const ctx = vm.createContext(sandbox);
    // Append an exports hook so we can invoke the real internal handlers directly
    const instrumented = `${bgSrc}\nglobalThis.__cbTest = { safeCloseVerifiedTabs, handleRpcCall, sendJson: (m) => {} };`;
    vm.runInContext(instrumented, ctx);
    // Capture rpc.result sent by handleRpcCall
    ctx.sendJson = (msg) => sentMessages.push(msg);
    const callRpc = async (action, payload) => {
      sentMessages.length = 0;
      await ctx.__cbTest.handleRpcCall({ id: 'rpc_1', action, payload });
      const reply = sentMessages.find((m) => m.type === 'rpc.result');
      assert.ok(reply, `Expected rpc.result for ${action}`);
      if (!reply.ok) throw new Error(reply.error);
      return reply.result;
    };
    return { ctx, callRpc, groupedCalls, groupMeta, removedTabIds };
  }

  // 1. H06: safeCloseVerifiedTabs checks pendingUrl AND verifies keeperId still exists with expected URL!
  {
    const tabsMap = new Map([
      [1, { id: 1, url: 'https://example.org/dup', pinned: false }],
      [2, { id: 2, url: 'https://example.org/dup', pendingUrl: 'https://example.org/navigating', pinned: false }],
      [3, { id: 3, url: 'https://example.org/orphan', pinned: false }],
      [4, { id: 4, url: 'https://example.org/dup', pinned: false }],
    ]);
    const w = bootWorker({ tabsMap, windowsSet: new Set([1]) });
    const closeRes = await w.ctx.__cbTest.safeCloseVerifiedTabs([
      { id: 2, url: 'https://example.org/dup', keeperId: 1 },
      { id: 3, url: 'https://example.org/orphan', keeperId: 999 }, // keeper missing!
      { id: 4, url: 'https://example.org/dup', keeperId: 1 },
    ]);
    assert.deepEqual(Array.from(closeRes.closedTabIds), [4], 'Only verified duplicate with intact keeper may close');
    assert.equal(closeRes.skippedTabs.find((s) => s.id === 2)?.reason, 'navigated');
    assert.equal(closeRes.skippedTabs.find((s) => s.id === 3)?.reason, 'keeper-missing');
  }

  // 2. H07: scanner.fetchPage never matches different SPA hash route & never falls back when CSS selector misses!
  {
    const tabsMap = new Map([
      [10, { id: 10, url: 'https://spa.example/#/about', pinned: false }],
      [11, { id: 11, url: 'https://spa.example/#/pricing', pinned: false }],
    ]);
    const w1 = bootWorker({ tabsMap, windowsSet: new Set([1]), scriptResult: { matched: false, text: '' } });
    const missRes = await w1.callRpc('scanner.fetchPage', {
      url: 'https://spa.example/#/pricing',
      cssSelector: '#missing-price',
      useOpenTab: true,
    });
    assert.equal(missRes.ok, false);
    assert.equal(missRes.selectorMatched, false);

    // Different hash route (#/settings not open) with onlyOpenTab MUST NOT match #/about!
    const routeMiss = await w1.callRpc('scanner.fetchPage', {
      url: 'https://spa.example/#/settings',
      useOpenTab: true,
      onlyOpenTab: true,
    });
    assert.equal(routeMiss.ok, false);
    assert.equal(routeMiss.via, 'none');
  }

  // 3. M01: Resumable sessions.restore across simulated MV3 service worker restart reconstructs Tab Group across prior + new tabs!
  {
    const tabsMap = new Map();
    const windowsSet = new Set();
    const sessionTabs = [
      { url: 'https://example.org/t1', window_key: 'win_1', group_key: 'grp_1', group_title: 'Research', group_color: 'blue' },
      { url: 'https://example.org/t2', window_key: 'win_1', group_key: 'grp_1', group_title: 'Research', group_color: 'blue' },
    ];

    // Pass 1: tab 2 fails transiently, tab 1 succeeds and persists to chrome.storage.session
    const w1 = bootWorker({ tabsMap, windowsSet, failTabUrl: 'https://example.org/t2' });
    const r1 = await w1.callRpc('sessions.restore', { operationId: 'op_restore_m01', tabs: sessionTabs, openInNewWindow: true });
    assert.equal(r1.opened, 1);
    assert.equal(r1.failed, 1);
    assert.equal(tabsMap.size, 1);

    // Pass 2: Simulate MV3 Service Worker termination & cold restart (brand new worker instance, same chrome.storage.session!)
    const w2 = bootWorker({ tabsMap, windowsSet, failTabUrl: null });
    const r2 = await w2.callRpc('sessions.restore', { operationId: 'op_restore_m01', tabs: sessionTabs, openInNewWindow: true });
    assert.equal(r2.skipped, 1, 'Already-restored tab 1 must be skipped after SW restart');
    assert.equal(r2.opened, 1, 'Only missing tab 2 should open on resume');
    assert.equal(r2.failed, 0);
    assert.equal(tabsMap.size, 2, 'Zero duplicate tabs created across restart');
    assert.equal(windowsSet.size, 1, 'Resumed tab must join existing restored window');
    const lastGroupCall = w2.groupedCalls[w2.groupedCalls.length - 1];
    assert.equal(lastGroupCall.tabIds.length, 2, 'Chrome Tab Group must include BOTH prior and resumed tabs');
  }
});

console.log(`\nALL ${passed} REVIEW REGRESSION TESTS PASSED!`);
