// Comprehensive regression test suite for Chrome-Band Software Review findings R01-R18.
// Uses Node's built-in `node:sqlite` adapter for `tjs:sqlite` (zero modifications to real user DB).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
const { UrlScanner } = await import('file:///' + path.join(backendDir, 'scanner.js').replaceAll('\\', '/'));
const { FaviconCache } = await import('file:///' + path.join(backendDir, 'favicons.js').replaceAll('\\', '/'));
const { canonicalizeUrl, isStorableUrl, classifyLaunchUrl, isPrivateHostname } = await import(
  'file:///' + path.join(backendDir, 'url.js').replaceAll('\\', '/')
);
const { SemanticEngine } = await import('file:///' + path.join(frontendDir, 'semantic.js').replaceAll('\\', '/'));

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
  bridge._handleWsOpen({ sendText() {}, close() {} });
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
  bridge._handleWsOpen({ sendText() {}, close() {} });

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
  bridge._handleWsOpen({ sendText() {}, close() {} });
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

console.log(`\nALL ${passed} REVIEW REGRESSION TESTS PASSED!`);
