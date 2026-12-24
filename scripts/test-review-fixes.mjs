// Comprehensive regression test suite for Chrome-Band Software Review findings R01-R18.
// Uses Node's built-in `node:sqlite` adapter for `tjs:sqlite` (zero modifications to real user DB).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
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
  .replace('./url.js', new URL('file:///' + path.join(backendDir, 'url.js').replaceAll('\\', '/')).href)
  .replace('./bookmark-tree.js', new URL('file:///' + path.join(backendDir, 'bookmark-tree.js').replaceAll('\\', '/')).href);

const { ChromeBandDB } = await import('data:text/javascript;base64,' + Buffer.from(dbSrc).toString('base64'));
const { ExtensionBridge } = await import('file:///' + path.join(backendDir, 'bridge.js').replaceAll('\\', '/'));
const { UrlScanner, readTextBounded, buildWatchConfigKey } = await import(
  'file:///' + path.join(backendDir, 'scanner.js').replaceAll('\\', '/')
);
const { FaviconCache } = await import('file:///' + path.join(backendDir, 'favicons.js').replaceAll('\\', '/'));
const { canonicalizeUrl, isStorableUrl, classifyLaunchUrl, isPrivateHostname } = await import(
  'file:///' + path.join(backendDir, 'url.js').replaceAll('\\', '/')
);
const { isOsUserProfileAppDataPath, resolveSelfContainedDataDir } = await import(
  'file:///' + path.join(backendDir, 'portable.js').replaceAll('\\', '/')
);
const { SemanticEngine } = await import('file:///' + path.join(frontendDir, 'semantic.js').replaceAll('\\', '/'));
const {
  isScannerEntryBroken,
  renderScannerView,
  renderInboxTreeView,
  renderLiveTabsView,
  formatMemoryGb,
  classifyChromeRamLevel,
  renderChromeRamCard,
  formatWindowTitleTelemetry,
} = await import(
  'file:///' + path.join(frontendDir, 'ui.js').replaceAll('\\', '/')
);
const { installZoomLock, ZOOM_POLICIES, isZoomShortcutEvent } = await import(
  'file:///' + path.join(frontendDir, 'zoom-lock.js').replaceAll('\\', '/')
);
import { spawnSync } from 'node:child_process';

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

  // 2. Delayed success reconciliation (v4 C02): NEVER speculatively auto-bind node 777 without affirmative proof;
  //    instead move op to 'review' with candidateMatches, issue ZERO duplicate creates, and bind only after explicit confirmation!
  let createAttempts = 0;
  bridge.callExtension = async (action) => {
    if (action === 'bookmarks.getTree') {
      return [{
        id: '0',
        children: [{
          id: '1',
          parentId: '0',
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

  // Fire two simultaneous flushes — serialization ensures zero duplicate calls and zero speculative binding!
  await Promise.all([bridge.flushBookmarkSyncQueue(), bridge.flushBookmarkSyncQueue()]);
  assert.equal(createAttempts, 0, 'Uncertain create must never issue a duplicate create');
  assert.equal(db.getItem(item.id).chrome_bookmark_id, null, 'v4 C02: must NOT speculatively bind 777 without explicit confirmation');
  const reviewList = db.listSyncOps({ includeFailed: true });
  assert.equal(reviewList.length, 1);
  assert.equal(reviewList[0].status, 'review');
  assert.deepEqual(reviewList[0].payload.candidateMatches.map((c) => c.id), ['777']);
  // Explicit user confirmation binds original local item cleanly!
  db.confirmUncertainCreateAssociation(reviewList[0].id, '777');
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

  // v4 C02: Timed-out create moves to 'review' with candidate '10' without speculative auto-binding or duplicate creates!
  const reviewOpsFirst = db.listSyncOps({ includeFailed: true });
  assert.equal(reviewOpsFirst.length, 1);
  assert.equal(reviewOpsFirst[0].status, 'review');
  assert.equal(db.getItem(created.id).chrome_bookmark_id, null);
  assert.deepEqual(reviewOpsFirst[0].payload.candidateMatches.map((c) => c.id), ['10']);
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

  // Explicit user confirmation associates '10' cleanly to original local ID!
  db.confirmUncertainCreateAssociation(reviewOpsFirst[0].id, '10');
  assert.equal(db.getItem(created.id).chrome_bookmark_id, '10');
  assert.equal(db.listSyncOps({ includeFailed: true }).length, 0);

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

// ── Live Tab Chrome RAM Telemetry Card (Option A + RAM Chip SVG + GiB) ───────
await test('Live Chrome RAM card formats x.xx GiB, classifies color thresholds, renders RAM chip SVG, and tracks delta vs peak & discardable count', async () => {
  assert.equal(formatMemoryGb(4.824), '4.82 GiB');
  assert.equal(formatMemoryGb(0), '0.00 GiB');
  assert.equal(formatMemoryGb(-1), '0.00 GiB');

  assert.equal(classifyChromeRamLevel(1.64), 'ok');
  assert.equal(classifyChromeRamLevel(3.0), 'med');
  assert.equal(classifyChromeRamLevel(5.99), 'med');
  assert.equal(classifyChromeRamLevel(6.0), 'high');

  const html = renderChromeRamCard(
    {
      available: true,
      status: 'ok',
      matchedCount: 38,
      sampledCount: 38,
      failedCount: 0,
      processCount: 38,
      privateGiB: 4.82,
      workingSetGiB: 5.91,
      totalSystemGiB: 32,
      workingSetPercentOfSystem: 18.47,
    },
    {
      connected: true,
      tabs: [
        { id: 1, active: true, pinned: false, audible: false, discarded: false },
        { id: 2, active: false, pinned: false, audible: false, discarded: false },
        { id: 3, active: false, pinned: true, audible: false, discarded: false },
        { id: 4, active: false, pinned: false, audible: false, discarded: true },
      ],
    },
    5.45
  );
  assert.match(html, /id="liveChromeRamCard"/);
  assert.match(html, /4\.82 GiB/);
  assert.match(html, /-0\.63 GiB vs peak/);
  assert.match(html, /38 procs/);
  assert.match(html, /1 discarded · 3 active/);
  assert.match(html, /data-action="freeze-inactive-tabs"/);
  assert.match(html, /Discard \(1\)/);
  assert.match(html, /<svg[\s\S]*viewBox="0 0 24 24"/);
  assert.equal(renderChromeRamCard({ available: false }, { tabs: [] }, 0), '');
});

// ═════════════════════════════════════════════════════════════════════════════
// Third Review (v3) Regression Tests: C01–C02, H01–H04, M01–M06 + Appendix A
// ═════════════════════════════════════════════════════════════════════════════

// ── v3 C01: Guessed Folder Identity MUST NEVER Authorize Recursive Deletion ──
await test('v3 C01: lost-reply folder delete never issues removeTree for same-name remote folder, and confirmed non-empty folder refuses auto removeTree', async () => {
  const url = 'https://example.org/a';

  // 1. Appendix A probe: timed-out create + local delete + pre-existing remote Work folder (88) with child (89)
  {
    const db = new ChromeBandDB(':memory:');
    const bridge = new ExtensionBridge({ db });
    attachTestProfile(bridge, 'A');

    const folder = db.createBookmarkFolderAtomic({ name: 'Work', enqueue: true });
    const calls = [];
    const foreignTree = [{
      id: '0',
      children: [{
        id: '1',
        parentId: '0',
        title: 'Bar',
        children: [{
          id: '88',
          parentId: '1',
          title: 'Work',
          children: [{ id: '89', parentId: '88', title: 'Important', url }],
        }],
      }],
    }];
    bridge.callExtension = async (op, p) => {
      calls.push([op, p]);
      if (op === 'bookmarks.getTree') return foreignTree;
      if (op === 'bookmarks.create') {
        db.deleteFolderAtomicWithSync(folder.id);
        throw new Error('timeout');
      }
      return {};
    };
    await bridge.flushBookmarkSyncQueue();
    await bridge.flushBookmarkSyncQueue();

    assert.equal(calls.some(([op]) => op === 'bookmarks.remove' || op === 'bookmarks.removeTree'), false, 'MUST NEVER issue remove or removeTree from a guessed name match!');
    const ops = db.listSyncOps({ includeFailed: true });
    assert.equal(ops.length, 1);
    assert.equal(ops[0].status, 'review');
    db.close();
  }

  // 2. Positive create ack for folder that acquired a child in Chrome MUST refuse automatic removeTree!
  {
    const db = new ChromeBandDB(':memory:');
    const bridge = new ExtensionBridge({ db });
    attachTestProfile(bridge, 'A');

    const folder = db.createBookmarkFolderAtomic({ name: 'TempDir', enqueue: true });
    const calls = [];
    bridge.callExtension = async (op, p) => {
      calls.push([op, p]);
      if (op === 'bookmarks.create') {
        db.deleteFolderAtomicWithSync(folder.id);
        return { id: '501' };
      }
      if (op === 'bookmarks.getSubTree') {
        return [{ id: '501', title: 'TempDir', children: [{ id: '502', parentId: '501', title: 'Child', url }] }];
      }
      return {};
    };
    await bridge.flushBookmarkSyncQueue();
    assert.equal(calls.some(([op]) => op === 'bookmarks.removeTree'), false, 'Must refuse removeTree when confirmed folder has children');
    assert.equal(db.listSyncOps({ includeFailed: true }).some((o) => o.status === 'review'), true);
    db.close();
  }

  // 3. Positive create ack for an EMPTY folder performs empty-folder-only bookmarks.remove (NEVER bookmarks.removeTree — v4 C01)!
  {
    const db = new ChromeBandDB(':memory:');
    const bridge = new ExtensionBridge({ db });
    attachTestProfile(bridge, 'A');

    const folder = db.createBookmarkFolderAtomic({ name: 'EmptyTemp', enqueue: true });
    const calls = [];
    bridge.callExtension = async (op, p) => {
      calls.push([op, p]);
      if (op === 'bookmarks.create') {
        db.deleteFolderAtomicWithSync(folder.id);
        return { id: '601' };
      }
      if (op === 'bookmarks.getSubTree') return [{ id: '601', title: 'EmptyTemp', children: [] }];
      if (op === 'bookmarks.remove') return { removed: true };
      return [{ id: '0', children: [{ id: '1', parentId: '0', title: 'Bar', children: [] }] }];
    };
    await bridge.flushBookmarkSyncQueue();
    assert.equal(calls.some(([op]) => op === 'bookmarks.removeTree'), false, 'v4 C01: compensating delete must NEVER call bookmarks.removeTree');
    assert.equal(calls.some(([op, p]) => op === 'bookmarks.remove' && p?.id === '601'), true);
    db.close();
  }
});

// ── v3 C02: First Connection Never Adopts Ownerless Legacy Remote Mutations ──
await test('v3 C02: ownerless legacy remove/removeTree/update/move are quarantined to review and never sent to first connecting profile B', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });

  // Simulate legacy pre-ownership queue rows
  db.enqueueSyncOp('bookmarks.removeTree', { id: '42' });
  db.enqueueSyncOp('bookmarks.remove', { id: '43' });
  db.enqueueSyncOp('bookmarks.update', { id: '44', title: 'Stale' });
  db.enqueueSyncOp('bookmarks.move', { id: '45', parentId: '1' });
  // Plus one strictly local never-paired creation (should be adopted!)
  const localNew = db.createBookmarkItemAtomic({ url: 'https://example.org/local-new', title: 'Local New', enqueue: true });

  // Upgrade migration twice (idempotent)
  db._quarantineLegacyAndInterruptedSyncOps();
  db._quarantineLegacyAndInterruptedSyncOps();

  // First ever profile B connects
  attachTestProfile(bridge, 'B');
  const sent = [];
  bridge.callExtension = async (op, p) => {
    sent.push([op, p]);
    if (op === 'bookmarks.create') return { id: '701' };
    return [{ id: '0', children: [{ id: '1', parentId: '0', title: 'Bar', children: [{ id: '701', parentId: '1', url: 'https://example.org/local-new', title: 'Local New' }] }] }];
  };
  await bridge.flushBookmarkSyncQueue();

  // Zero legacy remote mutations dispatched to B!
  assert.equal(sent.some(([op]) => op !== 'bookmarks.create' && op !== 'bookmarks.getTree'), false, `Legacy remote ops must never fire: ${JSON.stringify(sent)}`);
  assert.equal(sent.filter(([op]) => op === 'bookmarks.create').length, 1);
  assert.equal(db.getItem(localNew.id).chrome_bookmark_id, '701');
  const reviewOps = db.listSyncOps({ includeFailed: true }).filter((o) => o.status === 'review');
  assert.equal(reviewOps.length, 4, 'All 4 ownerless legacy remote-ID mutations must remain quarantined in review');
  db.close();
});

// ── v3 H01: Invalid/Partial Tree Rejected BEFORE Reconciliation (Zero 2nd Create) ─
await test('v3 H01: partial/malformed Chrome trees never cause a second bookmarks.create after timeout', async () => {
  const badTrees = [
    [{ id: '1' }],
    [{ id: '0', children: [{ id: '1', parentId: '0', children: [{ id: '10', parentId: '99', url: 'https://example.org/x', title: 'WrongParent' }] }] }],
    [{ id: '0', children: [{ id: '1', parentId: '0', children: [{ id: '10', parentId: '1', url: 'https://example.org/x', title: 'Dup1' }, { id: '10', parentId: '1', url: 'https://example.org/y', title: 'Dup2' }] }] }],
  ];
  for (const badTree of badTrees) {
    const db = new ChromeBandDB(':memory:');
    const bridge = new ExtensionBridge({ db });
    attachTestProfile(bridge, 'A');
    db.createBookmarkFolderAtomic({ name: 'Work', enqueue: true });
    const calls = [];
    bridge.callExtension = async (op, p) => {
      calls.push([op, p]);
      if (op === 'bookmarks.getTree') return badTree;
      if (op === 'bookmarks.create') throw new Error('timeout');
      return {};
    };
    await bridge.flushBookmarkSyncQueue();
    await bridge.flushBookmarkSyncQueue();
    assert.equal(calls.filter(([op]) => op === 'bookmarks.create').length, 1, 'Must never issue a 2nd create after rejected tree');
    assert.equal(db.listSyncOps({ includeFailed: true })[0].status, 'uncertain');
    db.close();
  }
});

// ── v3 H02: Lossless Transactional Profile Mirror Round-Trip (Snapshots + Baselines) ─
await test('v3 H02: profile switch A -> B -> A preserves snapshots, watch baselines, tags, revisions, and rolls back atomically on mid-switch failure', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'A');

  const url = 'https://example.org/a';
  const item = db.createBookmarkItemAtomic({ url, title: 'Archived Article', chromeBookmarkId: '11' });
  db.setItemTags(item.id, ['research', 'offline']);
  db.upsertWatchConfig(item.id, { enabled: false, intervalMin: 30, fetchMode: 'auto' });
  db.commitWatchScanResult(item.id, {
    configKey: 'k1',
    contentHash: 'h1',
    extractedText: 'baseline text',
    httpStatus: 200,
    healthDetail: '200 OK',
  });
  db.saveSnapshot(item.id, { contentHash: 's1', extractedText: 'snap 1' });
  db.saveSnapshot(item.id, { contentHash: 's2', extractedText: 'snap 2' });
  db.updateItem(item.id, { url: 'https://example.org/a-v2' });
  db.saveSnapshot(item.id, { contentHash: 's3', extractedText: 'snap 3 rev2' });

  assert.equal(db.listSnapshots(item.id, 10, { allRevisions: true }).length, 3);
  assert.equal(db.getLatestSnapshot(item.id).extracted_text, 'snap 3 rev2');

  // 1. Injected failure between archive and activation MUST roll back atomically!
  assert.throws(
    () => bridge.confirmProfileReplacement('B', { onBeforeActivate: () => { throw new Error('Simulated disk/SQL failure'); } }),
    /Simulated disk/
  );
  assert.equal(db.getSetting('paired_profile_id'), 'A');
  assert.equal(db.listSnapshots(item.id, 10, { allRevisions: true }).length, 3);

  // 2. Full round-trip A -> B (with overlapping chrome ID '11') -> A preserves ALL snapshots, tags, revisions & watch config!
  bridge.confirmProfileReplacement('B');
  attachTestProfile(bridge, 'B');
  const itemB = db.createBookmarkItemAtomic({ url: 'https://b.example/', title: 'B Item', chromeBookmarkId: '11' });
  assert.equal(db.listItems({ space: 'bookmark' }).length, 1);
  assert.equal(db.listItems({ space: 'bookmark' })[0].id, itemB.id);

  bridge.confirmProfileReplacement('A');
  attachTestProfile(bridge, 'A');
  const restored = db.getItem(item.id);
  assert.ok(restored);
  assert.equal(restored.url_revision, 2);
  assert.deepEqual(restored.tags.map((t) => t.name).sort(), ['offline', 'research']);
  assert.equal(db.listSnapshots(item.id, 10, { allRevisions: true }).length, 3, 'All 3 snapshots across revisions must survive A -> B -> A');
  assert.equal(db.getLatestSnapshot(item.id).extracted_text, 'snap 3 rev2');
  assert.equal(db.getWatchConfig(item.id).enabled, 0);
  db.close();
});

// ── v3 H03: Separate Sync Counts, Safe Dismiss Audit, and Unblocking Switch ──
await test('v3 H03: countSyncOps separates review/failed/uncertain, dismissSyncOp refuses in-flight, logs audit, and unblocks profile switch', async () => {
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'A');

  db.enqueueSyncOp('bookmarks.create', { title: 'legacy' }, { ownerProfileId: 'A', status: 'review' });
  db.enqueueSyncOp('bookmarks.move', { id: '10', parentId: '1' }, { ownerProfileId: 'A', status: 'failed' });
  db.enqueueSyncOp('bookmarks.create', { title: 'unc', url: 'https://example.org/u' }, { ownerProfileId: 'A', localId: 'loc1', status: 'uncertain' });
  const seeded = db.listSyncOps({ includeFailed: true });
  const revId = seeded.find((o) => o.status === 'review').id;
  const failId = seeded.find((o) => o.status === 'failed').id;
  const uncId = seeded.find((o) => o.status === 'uncertain').id;

  const c1 = db.countSyncOps('A');
  assert.equal(c1.review, 1);
  assert.equal(c1.failed, 1);
  assert.equal(c1.uncertain, 1);
  assert.equal(c1.unresolved, 3);

  // Retry resets ONLY failed (leaves review & uncertain intact)
  db.retryFailedSyncOps();
  const afterRetry = db.countSyncOps('A');
  assert.equal(afterRetry.failed, 0);
  assert.equal(afterRetry.review, 1);
  assert.equal(afterRetry.uncertain, 1);

  // Cannot dismiss an actively in-flight op!
  db.markSyncOpInFlight(failId, true);
  assert.throws(() => db.dismissSyncOp(failId), /in flight/i);
  db.markSyncOpInFlight(failId, false);

  // Profile switch blocked until all unresolved ops for A are resolved/dismissed
  assert.throws(() => bridge.confirmProfileReplacement('B'), /unresolved/i);

  // Dismissing each op logs an audit entry and unblocks switching to B!
  db.dismissSyncOp(revId, { reason: 'Reviewed' });
  db.dismissSyncOp(failId, { reason: 'Reviewed' });
  db.dismissSyncOp(uncId, { reason: 'Reviewed' });
  assert.equal(db.listSyncResolutions().length, 3);
  assert.equal(db.countSyncOps('A').unresolved, 0);

  bridge.confirmProfileReplacement('B');
  assert.equal(db.getSetting('paired_profile_id'), 'B');
  db.close();
});

// ── v3 H04: Static Relative Import Resolution Gate Across All First-Party JS ─
await test('v3 H04: every relative JS import in app/src and extension resolves to an existing file on disk', async () => {
  const missing = [];
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!['node_modules', 'dist', 'ai', 'ort', 'models'].includes(ent.name)) walk(full);
      } else if (/\.(js|mjs)$/.test(ent.name)) {
        const text = fs.readFileSync(full, 'utf8');
        let m;
        while ((m = importRe.exec(text)) !== null) {
          const resolved = path.resolve(path.dirname(full), m[1]);
          if (!fs.existsSync(resolved)) {
            missing.push(`${path.relative(repoRoot, full)} -> ${m[1]}`);
          }
        }
      }
    }
  };
  walk(path.join(repoRoot, 'app', 'src'));
  walk(extDir);
  assert.deepEqual(missing, [], `Broken relative imports: ${missing.join(', ')}`);
});

// ── v3 M01: Stale Scanner Failure Never Marks Replacement URL Broken ─────────
await test('v3 M01: stale request failure, delayed 404, or disabled watch makes zero writes against replacement URL', async () => {
  const db = new ChromeBandDB(':memory:');
  const url = 'https://example.org/a';
  const id = db.stashTab({ url, title: 'old' }).item.id;
  db.upsertWatchConfig(id, { enabled: true });

  const origFetch = globalThis.fetch;
  try {
    // 1. Appendix A probe: URL replaced while old request is in flight, then old request throws!
    globalThis.fetch = async () => {
      db.updateItem(id, { url: 'https://example.net/new' });
      throw new Error('old request failed');
    };
    const r1 = await new UrlScanner({ db }).scanItem(id);
    assert.equal(r1.staleUrlRevision, true);
    assert.equal(db.getItem(id).watch_status, 'watching', 'Replacement URL must NOT be marked error');
    assert.equal(db.getWatchConfig(id).health_detail, '', 'Replacement URL must NOT inherit old error detail');

    // 2. Delayed HTTP 404 after watch disabled must NOT overwrite status!
    globalThis.fetch = async () => {
      db.upsertWatchConfig(id, { enabled: false });
      return new Response('Not found', { status: 404 });
    };
    const r2 = await new UrlScanner({ db }).scanItem(id);
    assert.equal(r2.staleUrlRevision, true);
    assert.equal(db.getItem(id).watch_status, 'idle');
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

// ── v3 M03: Invalid Snapshot Handle & Partial Telemetry Accounting ───────────
await test('v3 M03: chrome-memory reports unavailable on invalid snapshot handle and never mixes working set into zero private commit', async () => {
  const src = fs
    .readFileSync(path.join(backendDir, 'chrome-memory.js'), 'utf8')
    .replace("import { dlopen } from 'tjs:ffi';", 'const dlopen = () => { throw new Error("stub"); };');
  const { ChromeMemoryMonitor } = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));

  // 1. Appendix A probe: invalid snapshot handle (-1) MUST return available: false, status: 'snapshot-failed'!
  const m1 = new ChromeMemoryMonitor();
  m1.available = true;
  m1.kernel32 = {
    symbols: {
      CreateToolhelp32Snapshot: () => -1,
      GlobalMemoryStatusEx: () => 0,
    },
  };
  const s1 = m1.sample({ force: true });
  assert.equal(s1.available, false);
  assert.equal(s1.status, 'snapshot-failed');
  assert.equal(s1.privateGiB, 0);

  // 2. Partial access failure + valid zero private usage does NOT substitute WorkingSet into PrivateUsage!
  const fakeProcs = [
    { pid: 101, exe: 'chrome.exe', openOk: true, ws: 200n * 1024n * 1024n, priv: 0n },
    { pid: 102, exe: 'chrome.exe', openOk: false, ws: 0n, priv: 0n },
  ];
  let idx = 0;
  const writeEntry = (buf, proc) => {
    buf.fill(0);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 304, true);
    dv.setUint32(8, proc.pid, true);
    for (let i = 0; i < proc.exe.length; i++) buf[44 + i] = proc.exe.charCodeAt(i);
  };
  const m2 = new ChromeMemoryMonitor();
  m2.available = true;
  m2.kernel32 = {
    symbols: {
      CreateToolhelp32Snapshot: () => 77,
      Process32First: (_h, buf) => { idx = 0; writeEntry(buf, fakeProcs[0]); return 1; },
      Process32Next: (_h, buf) => { idx++; if (idx >= fakeProcs.length) return 0; writeEntry(buf, fakeProcs[idx]); return 1; },
      OpenProcess: (_a, _b, pid) => (fakeProcs.find((p) => p.pid === pid)?.openOk ? pid : 0),
      K32GetProcessMemoryInfo: (hProc, buf) => {
        const proc = fakeProcs.find((p) => p.pid === hProc);
        const dv = new DataView(buf.buffer);
        dv.setBigUint64(16, proc.ws, true);
        dv.setBigUint64(72, proc.priv, true);
        return 1;
      },
      GlobalMemoryStatusEx: () => 0,
      CloseHandle: () => 1,
    },
  };
  const s2 = m2.sample({ force: true });
  assert.equal(s2.available, true);
  assert.equal(s2.status, 'partial');
  assert.equal(s2.matchedCount, 2);
  assert.equal(s2.sampledCount, 1);
  assert.equal(s2.failedCount, 1);
  assert.equal(s2.privateBytes, 0, 'Must NEVER substitute workingSetBytes into privateBytes');
  assert.equal(s2.workingSetBytes, 200 * 1024 * 1024);
});

// ── v3 M02 & M04: Extension Verified Bulk Discard & Isolated Concurrent Restores ─
await test('v3 M02 & M04: real extension background.js re-checks discard eligibility live and isolates concurrent session restore checkpoints', async () => {
  const bgSrc = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');
  const sharedSessionStore = {};
  let nextTabId = 400;
  let nextWinId = 700;

  function bootWorker({ tabsMap, windowsSet }) {
    const sentMessages = [];
    const discardedIds = [];
    const mkListener = () => ({ addListener() {} });
    const fakeChrome = {
      storage: {
        session: {
          get: async (query) => {
            const out = {};
            for (const [k, def] of Object.entries(query || {})) {
              out[k] = Object.prototype.hasOwnProperty.call(sharedSessionStore, k) ? sharedSessionStore[k] : def;
            }
            return out;
          },
          set: async (obj) => { Object.assign(sharedSessionStore, obj); },
        },
        local: { get: async (d) => d, set: async () => {} },
      },
      action: { setBadgeText: async () => {}, setBadgeTextColor: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
      alarms: { create() {}, onAlarm: mkListener() },
      commands: { onCommand: mkListener() },
      runtime: { onInstalled: mkListener(), onStartup: mkListener(), onMessage: mkListener(), getManifest: () => ({ version: '0.8.0' }), getURL: (p) => p },
      bookmarks: { onCreated: mkListener(), onChanged: mkListener(), onMoved: mkListener(), onRemoved: mkListener(), onChildrenReordered: mkListener(), onImportEnded: mkListener() },
      windows: {
        get: async (id) => (windowsSet.has(id) ? { id } : Promise.reject(new Error('No window'))),
        create: async ({ url }) => {
          const wid = nextWinId++;
          const tid = nextTabId++;
          windowsSet.add(wid);
          const tab = { id: tid, windowId: wid, url, pinned: false };
          tabsMap.set(tid, tab);
          return { id: wid, tabs: [tab] };
        },
      },
      tabs: {
        onCreated: mkListener(), onUpdated: mkListener(), onRemoved: mkListener(), onMoved: mkListener(), onActivated: mkListener(), onAttached: mkListener(), onDetached: mkListener(),
        query: async () => Array.from(tabsMap.values()),
        get: async (id) => {
          const t = tabsMap.get(id);
          if (!t) throw new Error('No tab');
          return t;
        },
        create: async ({ windowId, url, pinned }) => {
          const tid = nextTabId++;
          const tab = { id: tid, windowId: windowId ?? 700, url, pinned: !!pinned };
          tabsMap.set(tid, tab);
          return tab;
        },
        discard: async (id) => {
          discardedIds.push(id);
          const t = tabsMap.get(id);
          if (t) t.discarded = true;
          return t;
        },
      },
      tabGroups: { onCreated: mkListener(), onUpdated: mkListener(), onRemoved: mkListener() },
    };

    const ctx = vm.createContext({
      chrome: fakeChrome, console, URL, Set, Map, TextDecoder, TextEncoder, Uint8Array, AbortController,
      setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto,
      fetch: async () => new Response('', { status: 200 }),
      WebSocket: class FakeWS { constructor() { this.readyState = 3; } close() {} send() {} },
    });
    vm.runInContext(`${bgSrc}\nglobalThis.__cbTest = { handleRpcCall };`, ctx);
    ctx.sendJson = (m) => sentMessages.push(m);
    const callRpc = async (action, payload) => {
      const myId = `rpc_${Math.random().toString(36).slice(2, 8)}`;
      await ctx.__cbTest.handleRpcCall({ id: myId, action, payload });
      const reply = sentMessages.find((m) => m.type === 'rpc.result' && m.id === myId);
      assert.ok(reply, `Expected rpc.result for ${action}`);
      if (!reply.ok) throw new Error(reply.error);
      return reply.result;
    };
    return { callRpc, discardedIds };
  }

  // 1. M02: Bulk discard skips newly pinned, audible, active, navigated, already-discarded, and closed tabs!
  {
    const tabsMap = new Map([
      [1, { id: 1, url: 'https://a.example/', pinned: true, active: false, audible: false, discarded: false }],
      [2, { id: 2, url: 'https://b.example/', pinned: false, active: false, audible: true, discarded: false }],
      [3, { id: 3, url: 'https://c.example/', pinned: false, active: false, audible: false, discarded: false, pendingUrl: 'https://other.example/' }],
      [4, { id: 4, url: 'https://d.example/', pinned: false, active: false, audible: false, discarded: false }],
    ]);
    const w = bootWorker({ tabsMap, windowsSet: new Set([1]) });
    const res = await w.callRpc('tabs.discard', {
      expectedTabs: [
        { id: 1, url: 'https://a.example/', skipPinned: true, skipActive: true, skipAudible: true },
        { id: 2, url: 'https://b.example/', skipPinned: true, skipActive: true, skipAudible: true },
        { id: 3, url: 'https://c.example/', skipPinned: true, skipActive: true, skipAudible: true },
        { id: 4, url: 'https://d.example/', skipPinned: true, skipActive: true, skipAudible: true },
        { id: 99, url: 'https://gone.example/', skipPinned: true, skipActive: true, skipAudible: true },
      ],
    });
    assert.deepEqual(Array.from(res.discarded), [4]);
    assert.equal(res.skippedTabs.find((s) => s.id === 1)?.reason, 'pinned');
    assert.equal(res.skippedTabs.find((s) => s.id === 2)?.reason, 'audible');
    assert.equal(res.skippedTabs.find((s) => s.id === 3)?.reason, 'navigated');
    assert.equal(res.skippedTabs.find((s) => s.id === 99)?.reason, 'already-closed');
    assert.deepEqual(w.discardedIds, [4]);
  }

  // 2. M04: Two concurrent restores with distinct opIds write isolated storage keys & never overwrite each other across restart!
  {
    const tabsMap = new Map();
    const windowsSet = new Set();
    const w1 = bootWorker({ tabsMap, windowsSet });
    const sA = [{ url: 'https://dup.example/', window_key: 'w1' }, { url: 'https://dup.example/', window_key: 'w1' }];
    const sB = [{ url: 'https://other.example/', window_key: 'w2' }];

    const [rA, rB] = await Promise.all([
      w1.callRpc('sessions.restore', { operationId: 'op_concurrent_A', tabs: sA }),
      w1.callRpc('sessions.restore', { operationId: 'op_concurrent_B', tabs: sB }),
    ]);
    assert.equal(rA.opened, 2);
    assert.equal(rA.resumePersisted, true);
    assert.equal(rB.opened, 1);
    assert.equal(rB.resumePersisted, true);
    assert.ok(sharedSessionStore['cb_restore_op_op_concurrent_A']);
    assert.ok(sharedSessionStore['cb_restore_op_op_concurrent_B']);

    // Cold worker restart + retry both ops -> ZERO duplicate tabs opened!
    const w2 = bootWorker({ tabsMap, windowsSet });
    const rA2 = await w2.callRpc('sessions.restore', { operationId: 'op_concurrent_A', tabs: sA });
    const rB2 = await w2.callRpc('sessions.restore', { operationId: 'op_concurrent_B', tabs: sB });
    assert.equal(rA2.opened, 0);
    assert.equal(rA2.skipped, 2);
    assert.equal(rB2.opened, 0);
    assert.equal(rB2.skipped, 1);
    assert.equal(tabsMap.size, 3);
  }
});

// ── Inbox CRUD & Auto-WAL Checkpointing Durability ────────────────────────────
await test('Inbox CRUD & auto-WAL: folder/item create, update, move, cascade delete, and raw-file WAL checkpoint survive restarts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-inbox-crud-'));
  const dbPath = path.join(tmpDir, 'chrome-band.sqlite');
  const rawCopyPath = path.join(tmpDir, 'raw-copy-while-open.sqlite');

  let db1 = null;
  let dbRaw = null;
  let db2 = null;
  try {
    db1 = new ChromeBandDB(dbPath);

    // 1. Create Inbox folders (root + nested subfolder) and reject circular move
    const fRoot = db1.createFolder({ space: 'inbox', name: 'Electronics', parentId: null });
    const fSub = db1.createFolder({ space: 'inbox', name: 'MOSFETs', parentId: fRoot.id });
    const fKeep = db1.createFolder({ space: 'inbox', name: 'Keepers', parentId: null });
    assert.throws(() => db1.moveFolder(fRoot.id, fSub.id), /descendant/i);

    // 2. Create Inbox items including duplicate URL multiplicity & child records (tags, snapshot, watch, embedding)
    const i1 = db1.stashTab({ url: 'https://example.org/snubber', title: 'RC Snubber', folderId: null, tags: ['power'], note: 'initial' }).item;
    const i1Dup = db1.stashTab({ url: 'https://example.org/snubber', title: 'RC Snubber Copy', folderId: fKeep.id }).item;
    const iDel = db1.stashTab({ url: 'https://example.org/delete-me', title: 'Stale Link', folderId: fSub.id, tags: ['temp'] }).item;
    const iStay = db1.stashTab({ url: 'https://example.org/stay', title: 'Keeper Link', folderId: fKeep.id }).item;

    db1.saveSnapshot(iDel.id, { contentHash: 'h_del', extractedText: 'Cached text for deleted link' });
    db1.upsertWatchConfig(iDel.id, { enabled: true, intervalMin: 60 });
    db1.upsertEmbeddingsBatch([
      { itemId: iDel.id, model: 'Xenova/bge-small-en-v1.5', textHash: 'th_del', vectorBytes: new Uint8Array(16) },
    ]);

    // 3. Update & move i1 into fSub via exact api.updateItem path (updateBookmarkAtomicWithSync)
    const updated1 = db1.updateBookmarkAtomicWithSync(i1.id, {
      title: 'RC Snubber Design',
      url: 'https://example.org/snubber-v2',
      folderId: fSub.id,
      note: 'verified',
      tags: ['power', 'emc'],
    });
    assert.equal(updated1.title, 'RC Snubber Design');
    assert.equal(updated1.url, 'https://example.org/snubber-v2');
    assert.equal(updated1.folder_id, fSub.id);
    assert.deepEqual(updated1.tags.map((t) => t.name).sort(), ['emc', 'power']);

    // 4. Rename subfolder, delete iDel (must cascade all child tables), and delete fRoot (must cascade fSub & safely unfile i1 to Unsorted)
    const renamedSub = db1.renameBookmarkFolderAtomicWithSync(fSub.id, 'Gate Drive');
    assert.equal(renamedSub.name, 'Gate Drive');

    const delItemRes = db1.deleteItemAtomicWithSync(iDel.id);
    assert.equal(delItemRes.deleted, true);
    assert.equal(db1.getItem(iDel.id), null);
    assert.equal(db1.listSnapshots(iDel.id).length, 0);
    assert.equal(db1.getWatchConfig(iDel.id), null);
    assert.equal(db1.listEmbeddings('Xenova/bge-small-en-v1.5').some((e) => e.item_id === iDel.id), false);

    // Move i1 into fKeep before deleting fRoot, and move i1Dup into fSub so folder delete tests safe Unsorted fallback
    db1.updateBookmarkAtomicWithSync(i1.id, { folderId: fKeep.id });
    db1.updateBookmarkAtomicWithSync(i1Dup.id, { folderId: fSub.id });

    const delFolderRes = db1.deleteFolderAtomicWithSync(fRoot.id);
    assert.equal(delFolderRes.deleted, true);
    assert.equal(db1.getFolder(fRoot.id), null);
    assert.equal(db1.getFolder(fSub.id), null);
    assert.equal(db1.getItem(i1Dup.id)?.folder_id, null, 'Deleting Inbox folder must move links safely to Unsorted');
    assert.equal(db1.getItem(i1.id)?.folder_id, fKeep.id);
    assert.equal(db1.getItem(iStay.id)?.folder_id, fKeep.id);

    // Bookmark profile switch/archive must NEVER touch Inbox items or folders
    db1.pairInitialProfileAtomic('prof_inbox_guard');
    db1.archiveProfileMirror('prof_inbox_guard');
    db1.setSetting('ui_expanded_inbox_folders', JSON.stringify(['__unsorted__', fKeep.id]));

    // 5. Auto-WAL check: copy ONLY the main .sqlite file (WITHOUT -wal/-shm) while db1 is STILL OPEN!
    // Without automatic WAL checkpointing after writes, recent creates/moves/deletes would be stranded in -wal!
    fs.copyFileSync(dbPath, rawCopyPath);
    dbRaw = new ChromeBandDB(rawCopyPath);
    assert.deepEqual(dbRaw.listFolders('inbox').map((f) => f.name), ['Keepers'], 'Raw .sqlite copy must already contain folder CRUD via auto-WAL');
    const rawItems = dbRaw.listItems({ space: 'inbox' });
    assert.equal(rawItems.find((x) => x.id === iDel.id), undefined, 'Deleted link must NOT reappear in raw .sqlite copy');
    assert.equal(rawItems.find((x) => x.id === i1.id)?.folder_id, fKeep.id, 'Moved link must already be in Keepers in raw .sqlite copy');
    assert.equal(rawItems.find((x) => x.id === i1.id)?.title, 'RC Snubber Design');
    assert.equal(rawItems.find((x) => x.id === i1Dup.id)?.folder_id, null, 'Unfiled link must stay in Unsorted');
    assert.equal(rawItems.length, 3);
    dbRaw.close();
    dbRaw = null;

    // 6. Clean close must truncate -wal, and full reopen from disk must reload exact Inbox tree state
    db1.close();
    db1 = null;
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      assert.equal(fs.statSync(walPath).size, 0, 'Clean close must truncate WAL to 0 bytes');
    }

    db2 = new ChromeBandDB(dbPath);
    const reloadedFolders = db2.listFolders('inbox');
    const reloadedItems = db2.listItems({ space: 'inbox' });
    const reloadedExpanded = JSON.parse(db2.getSetting('ui_expanded_inbox_folders', '[]'));

    assert.deepEqual(reloadedFolders.map((f) => f.name), ['Keepers']);
    assert.equal(reloadedItems.length, 3);
    assert.equal(reloadedItems.find((x) => x.id === iDel.id), undefined, 'Deleted link must stay deleted after full restart');
    assert.equal(reloadedItems.find((x) => x.id === i1.id)?.folder_id, fKeep.id);
    assert.equal(reloadedItems.find((x) => x.id === i1Dup.id)?.folder_id, null);
    assert.deepEqual(reloadedExpanded, ['__unsorted__', fKeep.id]);

    const treeHtml = renderInboxTreeView(reloadedFolders, reloadedItems, {
      expandedIds: new Set(reloadedExpanded),
      selectedFolderId: fKeep.id,
    });
    assert.ok(treeHtml.includes('Keepers'));
    assert.ok(treeHtml.includes('RC Snubber Design'));
    assert.ok(treeHtml.includes('RC Snubber Copy'));
    assert.equal(treeHtml.includes('Stale Link'), false);
    db2.close();
    db2 = null;
  } finally {
    try { dbRaw?.close(); } catch {}
    try { db1?.close(); } catch {}
    try { db2?.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ── Self-Contained Portable Data Isolation (Zero AppData Writes) ──────────────
await test('Portable isolation: rejects Windows AppData fallback, anchors to exeDir/data, and build ships launcher.exe + data/.portable', async () => {
  // 1. Detects Windows AppData paths case-insensitively
  assert.equal(isOsUserProfileAppDataPath('C:\\Users\\Alice\\AppData\\Roaming\\com.chromeband.app'), true);
  assert.equal(isOsUserProfileAppDataPath('C:/Users/Alice/AppData/Local/com.chromeband.app/Cache'), true);
  assert.equal(isOsUserProfileAppDataPath('D:\\Portable\\Chrome-Band\\data'), false);

  // 2. If TinyJS ever returns an AppData path, resolver refuses it and anchors beside chrome-band.exe
  assert.equal(
    resolveSelfContainedDataDir({
      appPathsData: 'C:\\Users\\Alice\\AppData\\Roaming\\com.chromeband.app',
      exePath: 'D:\\Portable\\Chrome-Band\\chrome-band.exe',
      cwd: 'C:\\Windows\\System32',
    }),
    'D:/Portable/Chrome-Band/data'
  );

  // 3. Valid portable paths.data stays intact; explicit env override wins
  assert.equal(
    resolveSelfContainedDataDir({
      appPathsData: 'D:\\Portable\\Chrome-Band\\data',
      exePath: 'D:\\Portable\\Chrome-Band\\chrome-band.exe',
    }),
    'D:/Portable/Chrome-Band/data'
  );
  assert.equal(
    resolveSelfContainedDataDir({
      envDataDir: 'E:\\CustomData\\',
      appPathsData: 'D:\\Portable\\Chrome-Band\\data',
    }),
    'E:/CustomData'
  );

  // 4. Config & build script contract: tinyjs.json portable=true + build.ps1 ships launcher.exe & data/.portable
  const cfg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'app', 'tinyjs.json'), 'utf8'));
  assert.equal(cfg.portable, true, 'app/tinyjs.json must enable portable mode');
  const buildPs1 = fs.readFileSync(path.join(repoRoot, 'scripts', 'build.ps1'), 'utf8');
  assert.ok(buildPs1.includes("Name = 'launcher.exe'"), 'scripts/build.ps1 must publish launcher.exe for TinyJS portable mode');
  assert.ok(buildPs1.includes("'.portable'"), 'scripts/build.ps1 must ensure data/.portable exists for TinyJS portable mode');
});

// ═════════════════════════════════════════════════════════════════════════════
// Review v4 Regression Suite (C01-C02, H01-H04, M01-M04, L01)
// ═════════════════════════════════════════════════════════════════════════════

// ── v4 C01: Compensating Folder Deletion Uses Empty-Folder-Only Remove ───────
await test('v4 C01: compensating folder delete never calls removeTree on timeout, null/incomplete subtree, non-empty subtree, or remove failure', async () => {
  const scenarios = [
    { name: 'getSubTree timeout', subTreeFn: async () => { throw new Error('timeout'); } },
    { name: 'getSubTree null', subTreeFn: async () => null },
    { name: 'getSubTree empty array', subTreeFn: async () => [] },
    { name: 'getSubTree incomplete node without children array', subTreeFn: async () => [{ id: '31', title: 'Temp' }] },
    { name: 'getSubTree non-empty folder', subTreeFn: async () => [{ id: '31', title: 'Temp', children: [{ id: '32', parentId: '31', title: 'Child', url: 'https://example.org/' }] }] },
  ];

  for (const sc of scenarios) {
    const db = new ChromeBandDB(':memory:');
    const bridge = new ExtensionBridge({ db });
    attachTestProfile(bridge, 'B');
    const local = db.createBookmarkFolderAtomic({ name: 'Temp', enqueue: true });
    const calls = [];
    bridge.callExtension = async (op, p) => {
      calls.push([op, p]);
      if (op === 'bookmarks.create') {
        db.deleteFolderAtomicWithSync(local.id);
        return { id: '31' };
      }
      if (op === 'bookmarks.getSubTree') return sc.subTreeFn();
      return {};
    };
    await bridge.flushBookmarkSyncQueue();
    assert.equal(calls.some(([op]) => op === 'bookmarks.removeTree'), false, `${sc.name}: must NEVER call bookmarks.removeTree`);
    assert.equal(calls.some(([op]) => op === 'bookmarks.remove'), false, `${sc.name}: must NOT call bookmarks.remove without verified empty subtree`);
    const ops = db.listSyncOps({ includeFailed: true });
    assert.equal(ops.length, 1, `${sc.name}: compensating op must remain in review`);
    assert.equal(ops[0].status, 'review', `${sc.name}: status must be review`);
    db.close();
  }

  // Verified empty folder -> dispatches bookmarks.remove; if Chrome rejects (e.g. concurrent child added), moves to review & NEVER escalates to removeTree!
  {
    const db = new ChromeBandDB(':memory:');
    const bridge = new ExtensionBridge({ db });
    attachTestProfile(bridge, 'B');
    const local = db.createBookmarkFolderAtomic({ name: 'RaceDir', enqueue: true });
    const calls = [];
    bridge.callExtension = async (op, p) => {
      calls.push([op, p]);
      if (op === 'bookmarks.create') {
        db.deleteFolderAtomicWithSync(local.id);
        return { id: '41' };
      }
      if (op === 'bookmarks.getSubTree') return [{ id: '41', title: 'RaceDir', children: [] }];
      if (op === 'bookmarks.remove') throw new Error("Can't remove non-empty folder");
      return {};
    };
    await bridge.flushBookmarkSyncQueue();
    assert.equal(calls.some(([op]) => op === 'bookmarks.removeTree'), false, 'Must NEVER escalate failed bookmarks.remove to removeTree');
    assert.equal(calls.filter(([op]) => op === 'bookmarks.remove').length, 1);
    assert.equal(db.listSyncOps({ includeFailed: true })[0].status, 'review');
    db.close();
  }

  // Legacy persisted compensating bookmarks.removeTree op is downgraded to bookmarks.remove!
  {
    const db = new ChromeBandDB(':memory:');
    const bridge = new ExtensionBridge({ db });
    attachTestProfile(bridge, 'B');
    db.enqueueSyncOp('bookmarks.removeTree', { id: '51', compensating: true, checkEmptyFolder: true }, { entityType: 'folder', localId: 'fld_old', ownerProfileId: 'B' });
    db._quarantineLegacyAndInterruptedSyncOps();
    const ops = db.listSyncOps({ includeFailed: true });
    assert.equal(ops[0].op, 'bookmarks.remove', 'Migration must downgrade compensating removeTree to bookmarks.remove');
    db.close();
  }
});

// ── v4 C02: Uncertain Creates NEVER Speculatively Bind Permanent Chrome IDs ──
await test('v4 C02: uncertain create never binds pre-existing same-name Chrome folder 88, so later delete/rename/move never touches 88', async () => {
  const url = 'https://example.org/';
  const tree = [{
    id: '0',
    children: [{
      id: '1',
      parentId: '0',
      title: 'Bar',
      children: [{
        id: '88',
        parentId: '1',
        title: 'Work',
        children: [{ id: '89', parentId: '88', url, title: 'original' }],
      }],
    }],
  }];

  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'B');
  const local = db.createBookmarkFolderAtomic({ name: 'Work', enqueue: true });

  const calls = [];
  bridge.callExtension = async (op, p) => {
    calls.push([op, p]);
    if (op === 'bookmarks.create') throw new Error('timeout');
    if (op === 'bookmarks.getTree') return tree;
    return {};
  };

  await bridge.flushBookmarkSyncQueue();
  await bridge.flushBookmarkSyncQueue();

  assert.equal(db.getFolder(local.id)?.chrome_bookmark_id, null, 'Local folder must remain unbound (null) after uncertain create');
  const reviewOp = db.listSyncOps({ includeFailed: true })[0];
  assert.equal(reviewOp.status, 'review');
  assert.deepEqual(reviewOp.payload.candidateMatches.map((c) => c.id), ['88']);

  // Deleting local folder afterwards MUST NOT send remove or removeTree for Chrome folder 88!
  db.deleteFolderAtomicWithSync(local.id);
  await bridge.flushBookmarkSyncQueue();
  assert.equal(calls.some(([op, p]) => (op === 'bookmarks.remove' || op === 'bookmarks.removeTree') && p?.id === '88'), false, 'MUST NEVER delete Chrome folder 88!');
  db.close();
});

// ── v4 H01: Legacy Ownerless Mirrored Bookmarks Isolated From New Profile B ──
await test('v4 H01: first pairing isolates legacy ownerless mirrored bookmarks (colliding ID 89) from profile B and allows explicit claim by profile A', async () => {
  const url = 'https://example.org/';
  const treeB = [{
    id: '0',
    children: [{
      id: '1',
      parentId: '0',
      title: 'Bar',
      children: [{
        id: '88',
        parentId: '1',
        title: 'Work',
        children: [{ id: '89', parentId: '88', url, title: 'original' }],
      }],
    }],
  }];

  const db = new ChromeBandDB(':memory:');
  const oldItem = db.createBookmarkItemAtomic({
    url: 'https://other.example/',
    title: 'private',
    chromeBookmarkId: '89',
    note: 'A note',
  });
  db.setItemTags(oldItem.id, ['secret-a']);
  db.saveSnapshot(oldItem.id, { contentHash: 'ha', extractedText: 'Profile A private snapshot' });
  const localOnly = db.createBookmarkItemAtomic({ url: 'https://local-only.example/', title: 'Local Only', enqueue: true });

  // First pairing with Profile B isolates legacy remote-ID item 89 under __legacy_unassigned__!
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'B');
  db.syncChromeBookmarkTree(treeB, { ownerProfileId: 'B' });

  // Profile A's item is NOT live under Profile B and its metadata did NOT leak onto B's ID 89!
  assert.equal(db.getItem(oldItem.id), null, 'Legacy Profile A item must not remain live under Profile B');
  const bItem89 = db.getItemByChromeId('89');
  assert.ok(bItem89);
  assert.equal(bItem89.owner_profile_id, 'B');
  assert.equal(bItem89.title, 'original');
  assert.equal(bItem89.note, '', 'Profile B must NEVER inherit Profile A note');
  assert.deepEqual(bItem89.tags, [], 'Profile B must NEVER inherit Profile A tags');
  assert.equal(db.listSnapshots(bItem89.id, 5, { allRevisions: true }).length, 0);

  // Genuinely local-only item WAS adopted by Profile B!
  assert.equal(db.getItem(localOnly.id)?.owner_profile_id, 'B');

  // Legacy archive exists and can be explicitly claimed into Profile A with full metadata preserved!
  assert.equal(db.hasLegacyUnassignedArchive().exists, true);
  assert.equal(db.hasLegacyUnassignedArchive().items, 1);
  const claimed = db.claimLegacyBookmarkArchive('A');
  assert.equal(claimed.claimed, true);
  assert.equal(db.hasLegacyUnassignedArchive().exists, false);

  // Switching to Profile A restores Profile A's original item, note, tag, and snapshot!
  bridge.confirmProfileReplacement('A', { forceDiscardPending: true });
  attachTestProfile(bridge, 'A');
  const restoredA = db.getItem(oldItem.id);
  assert.ok(restoredA);
  assert.equal(restoredA.note, 'A note');
  assert.deepEqual(restoredA.tags.map((t) => t.name), ['secret-a']);
  assert.equal(db.listSnapshots(restoredA.id, 5, { allRevisions: true }).length, 1);
  db.close();
});

// ── v4 H02: Mid-Batch Offline Toggle & Background Abort ──────────────────────
await test('v4 H02: offline toggle mid-batch halts watch queue (single & multi-host), halts health HEAD->GET fallback, and aborts background work without spurious errors', async () => {
  const origFetch = globalThis.fetch;
  try {
    // 1. Same-host 6 due watches: toggle offline during first fetch -> 1 total start, 5 due untouched, zero errors!
    {
      const db = new ChromeBandDB(':memory:');
      const s = new UrlScanner({ db });
      const ids = [];
      for (let i = 0; i < 6; i++) {
        const id = db.stashTab({ url: `https://example.org/${i}` }).item.id;
        db.upsertWatchConfig(id, { enabled: true, fetchMode: 'html' });
        ids.push(id);
      }
      let hits = 0;
      globalThis.fetch = async () => {
        hits++;
        db.setSetting('offline_no_background_network', 'true');
        return new Response('<article>Article for a new website with a few more words.</article>');
      };
      const res = await s.scanDueWatches();
      assert.equal(hits, 1, 'Same-host batch must start only 1 request when offline enabled during first call');
      assert.equal(res.skippedOffline, true);
      const dueAfter = db.listDueWatches(Date.now(), 20);
      assert.equal(dueAfter.length, 5, 'Exactly 5 skipped watches must remain due');
      for (const d of dueAfter) {
        assert.equal(d.last_checked_at, null, 'Skipped watch due clock must not advance');
        assert.notEqual(d.watch_status, 'error', 'Skipped watch must not be marked error');
      }
      db.close();
    }

    // 2. Multi-host 6 due watches: zero requests started AFTER offline toggle!
    {
      const db = new ChromeBandDB(':memory:');
      const s = new UrlScanner({ db });
      for (let i = 0; i < 6; i++) {
        const id = db.stashTab({ url: `https://host-${i}.example/page` }).item.id;
        db.upsertWatchConfig(id, { enabled: true, fetchMode: 'html' });
      }
      let toggled = false;
      let startsAfterToggle = 0;
      globalThis.fetch = async () => {
        if (toggled) startsAfterToggle++;
        toggled = true;
        db.setSetting('offline_no_background_network', 'true');
        return new Response('<article>Multi-host article text with sufficient words.</article>');
      };
      await s.scanDueWatches();
      assert.equal(startsAfterToggle, 0, 'Multi-host batch must start ZERO requests after offline toggle');
      db.close();
    }

    // 3. Health audit batch: offline toggle on HEAD 405 must stop GET fallback AND remaining items!
    {
      const db = new ChromeBandDB(':memory:');
      const s = new UrlScanner({ db });
      for (let i = 0; i < 4; i++) {
        db.stashTab({ url: `https://health-${i}.example/` });
      }
      let healthHits = 0;
      globalThis.fetch = async () => {
        healthHits++;
        db.setSetting('offline_no_background_network', 'true');
        return new Response('', { status: 405, statusText: 'Method Not Allowed' });
      };
      const hRes = await s.runHealthAuditBatch(4, { background: true });
      assert.equal(healthHits, 1, 'Must stop before GET retry and remaining health items after offline toggle');
      assert.equal(hRes.skippedOffline, true);
      db.close();
    }

    // 4. abortBackgroundWork() cancels an in-flight background scan cleanly without error status!
    {
      const db = new ChromeBandDB(':memory:');
      const s = new UrlScanner({ db });
      const id = db.stashTab({ url: 'https://slow.example/article' }).item.id;
      db.upsertWatchConfig(id, { enabled: true, fetchMode: 'html' });
      globalThis.fetch = (_url, opts) => new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
      const p = s.scanItem(id, { background: true });
      db.setSetting('offline_no_background_network', 'true');
      s.abortBackgroundWork();
      const res = await p;
      assert.equal(res.skippedOffline, true);
      assert.equal(db.getWatchConfig(id).last_checked_at, null);
      assert.notEqual(db.getItem(id).watch_status, 'error');
      db.close();
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ── v4 H03: Exception-Safe Transaction Entry, Nesting Depth & Contention ─────
await test('v4 H03: failed BEGIN/SAVEPOINT preserves _txDepth=0, checkpoints once on outer commit, surfaces checkpoint failure without throwing, and handles real two-connection contention', async () => {
  // 1. Failed BEGIN IMMEDIATE leaves _txDepth === 0 and next outer tx checkpoints once
  {
    const db = new ChromeBandDB(':memory:');
    const origExec = db.db.exec.bind(db.db);
    db.db.exec = (sql) => {
      if (sql.startsWith('BEGIN')) throw new Error('database is locked (busy)');
      return origExec(sql);
    };
    assert.throws(() => db._tx(() => db.setSetting('a', 'b')), /busy/);
    assert.equal(db._txDepth, 0, '_txDepth must return to 0 after failed BEGIN');
    db.db.exec = origExec;

    let checkpoints = 0;
    db.checkpointWal = () => { checkpoints++; return { ok: true, busy: 0 }; };
    db._tx(() => db.setSetting('x', 'y'));
    assert.equal(db._txDepth, 0);
    assert.equal(checkpoints, 1, 'Next outer write must trigger exactly 1 checkpoint');
    assert.equal(db.getSetting('x'), 'y');
    db.close();
  }

  // 2. Failed SAVEPOINT inside outer tx rolls back outer cleanly and restores _txDepth === 0
  {
    const db = new ChromeBandDB(':memory:');
    const origExec = db.db.exec.bind(db.db);
    db.db.exec = (sql) => {
      if (sql.startsWith('SAVEPOINT')) throw new Error('savepoint failed');
      return origExec(sql);
    };
    let checkpoints = 0;
    db.checkpointWal = () => { checkpoints++; return { ok: true, busy: 0 }; };
    assert.throws(() => {
      db._tx(() => {
        db._run("INSERT OR REPLACE INTO settings (key, value) VALUES ('k_fail', 'v1')");
        db._tx(() => {});
      });
    }, /savepoint failed/);
    assert.equal(db._txDepth, 0);
    assert.equal(checkpoints, 0, 'Rolled-back outer tx must not checkpoint');
    assert.equal(db.getSetting('k_fail', ''), '', 'Outer tx write must be rolled back');
    db.db.exec = origExec;
    db._tx(() => db.setSetting('k_ok', 'v2'));
    assert.equal(db._txDepth, 0);
    assert.equal(checkpoints, 1);
    db.close();
  }

  // 3. Checkpoint failure is surfaced via getLastCheckpointStatus() without throwing after committed write
  {
    const db = new ChromeBandDB(':memory:');
    db.checkpointWal = () => { throw new Error('SQLITE_BUSY on checkpoint'); };
    db._tx(() => db.setSetting('committed_key', 'committed_val'));
    assert.equal(db.getSetting('committed_key'), 'committed_val');
    assert.equal(db.getLastCheckpointStatus().ok, false);
    assert.match(db.getLastCheckpointStatus().error, /SQLITE_BUSY/);
    db.close();
  }

  // 4. Two real SQLite connections contending on a disposable on-disk database
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chromeband-h03-'));
    const dbPath = path.join(tmpDir, 'contend.sqlite');
    let db1 = null;
    let db2 = null;
    let db3 = null;
    try {
      db1 = new ChromeBandDB(dbPath);
      db2 = new ChromeBandDB(dbPath);
      db1.db.exec('PRAGMA busy_timeout = 10;');
      db2.db.exec('PRAGMA busy_timeout = 10;');

      // Connection 1 holds a write transaction -> Connection 2 BEGIN IMMEDIATE fails with busy
      db1.db.exec('BEGIN IMMEDIATE;');
      assert.throws(() => db2._tx(() => db2.setSetting('c2', 'val')), /locked|busy/i);
      assert.equal(db2._txDepth, 0, 'Contended connection must keep _txDepth === 0');
      db1.db.exec('COMMIT;');

      // Now Connection 2 retries and succeeds cleanly!
      db2._tx(() => db2.setSetting('c2', 'val_after_retry'));
      assert.equal(db2._txDepth, 0);
      db1.close(); db1 = null;
      db2.close(); db2 = null;

      // Reopen and verify WAL & committed value intact
      db3 = new ChromeBandDB(dbPath);
      assert.equal(db3.getSetting('c2'), 'val_after_retry');
      db3.close(); db3 = null;
    } finally {
      try { db1?.close(); } catch {}
      try { db2?.close(); } catch {}
      try { db3?.close(); } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

// ── v4 H04: Single Canonical Packaged Portable Root ──────────────────────────
await test('v4 H04: refuses packaged AppData & UNC paths, resolves relative appPathsData against exeDir (not cwd), and normalizes dot segments', async () => {
  // 1. Packaged exe inside AppData + cwd inside AppData MUST throw explicit refusal!
  assert.throws(
    () => resolveSelfContainedDataDir({
      appPathsData: 'C:/Users/Test/AppData/Local/cache',
      exePath: 'C:/Users/Test/AppData/Local/Tools/chrome-band.exe',
      cwd: 'C:/Users/Test/AppData/Local/Tools',
    }),
    /refused|disallowed/i
  );

  // 2. Relative appPathsData ('./data') resolves against packaged exeDir, NEVER arbitrary cwd!
  assert.equal(
    resolveSelfContainedDataDir({
      appPathsData: './data',
      exePath: 'D:/Band/chrome-band.exe',
      cwd: 'C:/Other',
    }),
    'D:/Band/data'
  );

  // 3. Two different shortcut working directories yield the exact same absolute data root!
  const a = resolveSelfContainedDataDir({ appPathsData: './data', exePath: 'D:/Band/chrome-band.exe', cwd: 'C:/ShortcutA' });
  const b = resolveSelfContainedDataDir({ appPathsData: './data', exePath: 'D:/Band/chrome-band.exe', cwd: 'E:/ShortcutB' });
  assert.equal(a, 'D:/Band/data');
  assert.equal(b, 'D:/Band/data');

  // 4. UNC packaged exePath refused; UNC appPathsData ignored in favor of packaged exeDir/data
  assert.throws(
    () => resolveSelfContainedDataDir({ exePath: '\\\\fileserver\\share\\chrome-band.exe', cwd: 'C:/Temp' }),
    /refused|disallowed/i
  );
  assert.equal(
    resolveSelfContainedDataDir({
      appPathsData: '\\\\fileserver\\share\\data',
      exePath: 'D:/Band/chrome-band.exe',
      cwd: 'C:/Temp',
    }),
    'D:/Band/data'
  );

  // 5. Dot-segment escape ('../outside/data') is rejected; in-root normalization ('D:/Band/sub/../data') works
  assert.equal(
    resolveSelfContainedDataDir({
      appPathsData: '../outside/data',
      exePath: 'D:/Band/chrome-band.exe',
      cwd: 'C:/Temp',
    }),
    'D:/Band/data'
  );
  assert.equal(
    resolveSelfContainedDataDir({
      appPathsData: 'D:/Band/sub/../data',
      exePath: 'D:/Band/chrome-band.exe',
    }),
    'D:/Band/data'
  );

  // 6. Explicit CHROME_BAND_DATA_DIR override still works intentionally
  assert.equal(
    resolveSelfContainedDataDir({
      envDataDir: 'C:/Users/Test/AppData/Local/ExplicitOverride',
      exePath: 'D:/Band/chrome-band.exe',
    }),
    'C:/Users/Test/AppData/Local/ExplicitOverride'
  );
});

// ── v4 M01: Revision-Scoped Semantic Excerpt & Stale Vector Rejection ────────
await test('v4 M01: semantic indexing excludes prior-revision snapshots after local or Chrome URL edit, invalidates old vectors, and rejects stale writes', async () => {
  const db = new ChromeBandDB(':memory:');
  const id = db.stashTab({ url: 'https://example.org/old', title: 'old' }).item.id;
  db.saveSnapshot(id, { contentHash: 'x1', extractedText: 'OLD ARCHIVE' });
  db.upsertEmbeddingsBatch([{ itemId: id, textHash: 'h1', urlRevision: 1, vectorBytes: new Uint8Array([1, 2, 3, 4]) }]);
  assert.equal(db.listEmbeddings().length, 1);

  // Local URL change -> revision 2, empty current excerpt, old vector invalidated, historical snapshot still accessible
  db.updateItem(id, { url: 'https://other.example/new' });
  assert.equal(db.getItem(id).url_revision, 2);
  assert.equal(db.listSnapshots(id).length, 0);
  assert.equal(db.listSnapshots(id, 5, { allRevisions: true }).length, 1);
  assert.equal(db.listItemsForEmbedding()[0].snapshot_excerpt, '', 'Embedding excerpt must be empty for rev 2');
  assert.equal(db.listEmbeddings().length, 0, 'Stale rev 1 vector must be invalidated on URL change');

  // Late write carrying obsolete urlRevision=1 MUST be rejected!
  const staleSaved = db.upsertEmbeddingsBatch([{ itemId: id, textHash: 'h1', urlRevision: 1, vectorBytes: new Uint8Array([9, 9, 9, 9]) }]);
  assert.equal(staleSaved, 0);
  assert.equal(db.listEmbeddings().length, 0);

  // Second indexing pass with new rev 2 snapshot succeeds and deterministic equal-timestamp ordering picks newest rowid
  db.saveSnapshot(id, { contentHash: 'x2', extractedText: 'NEW REV2 FIRST' });
  db.saveSnapshot(id, { contentHash: 'x3', extractedText: 'NEW REV2 LATEST' });
  assert.equal(db.listItemsForEmbedding()[0].snapshot_excerpt, 'NEW REV2 LATEST');
  const savedRev2 = db.upsertEmbeddingsBatch([{ itemId: id, textHash: 'h2', urlRevision: 2, vectorBytes: new Uint8Array([5, 6, 7, 8]) }]);
  assert.equal(savedRev2, 1);

  // Chrome-originated bookmark URL edit also increments url_revision & invalidates stale vector!
  const bridge = new ExtensionBridge({ db });
  attachTestProfile(bridge, 'P1');
  const bmk = db.createBookmarkItemAtomic({ url: 'https://bmk.example/v1', title: 'Bmk', chromeBookmarkId: '500' });
  db.saveSnapshot(bmk.id, { contentHash: 'b1', extractedText: 'OLD BMK SNAP' });
  db.upsertEmbeddingsBatch([{ itemId: bmk.id, textHash: 'bh1', urlRevision: 1, vectorBytes: new Uint8Array([1, 1, 1, 1]) }]);
  db.syncChromeBookmarkTree([{
    id: '0',
    children: [{ id: '1', parentId: '0', title: 'Bar', children: [{ id: '500', parentId: '1', title: 'Bmk', url: 'https://bmk.example/v2' }] }],
  }], { ownerProfileId: 'P1' });
  const bmkAfter = db.getItem(bmk.id);
  assert.equal(bmkAfter.url_revision, 2);
  const embRow = db.listItemsForEmbedding().find((r) => r.id === bmk.id);
  assert.equal(embRow.snapshot_excerpt, '');
  assert.equal(db.listEmbeddings().some((e) => e.item_id === bmk.id), false);
  db.close();
});

// ── v4 M02: Build Publication Journal Protection & Marker-Before-Activate ────
await test('v4 M02: build.ps1 refuses publication when unresolved journal exists, blocks activation when .portable marker fails, and preserves user data', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'chromeband-m02-'));
  const fakeStage = path.join(tmpBase, 'stage');
  const destDir = path.join(tmpBase, 'dest');
  try {
    // Build minimal valid staged dist matching build.ps1's declared resource manifest
    fs.mkdirSync(path.join(fakeStage, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(fakeStage, 'chrome-band.exe'), Buffer.alloc(1048576 + 16, 0x41));
    fs.writeFileSync(path.join(fakeStage, 'launcher.exe'), Buffer.alloc(262144 + 16, 0x42));
    const reqResources = [
      'ai/transformers.min.js',
      'ai/ort/ort-wasm-simd-threaded.asyncify.mjs',
      'ai/ort/ort-wasm-simd-threaded.asyncify.wasm',
      'ai/models/Xenova/bge-small-en-v1.5/config.json',
      'ai/models/Xenova/bge-small-en-v1.5/special_tokens_map.json',
      'ai/models/Xenova/bge-small-en-v1.5/tokenizer_config.json',
      'ai/models/Xenova/bge-small-en-v1.5/tokenizer.json',
      'ai/models/Xenova/bge-small-en-v1.5/onnx/model_quantized.onnx',
      'ai/models/Xenova/flan-t5-small/config.json',
      'ai/models/Xenova/flan-t5-small/generation_config.json',
      'ai/models/Xenova/flan-t5-small/special_tokens_map.json',
      'ai/models/Xenova/flan-t5-small/spiece.model',
      'ai/models/Xenova/flan-t5-small/tokenizer_config.json',
      'ai/models/Xenova/flan-t5-small/tokenizer.json',
      'ai/models/Xenova/flan-t5-small/onnx/encoder_model_quantized.onnx',
      'ai/models/Xenova/flan-t5-small/onnx/decoder_model_merged_quantized.onnx',
    ];
    for (const rel of reqResources) {
      const full = path.join(fakeStage, 'resources', rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'ok');
    }

    // Seed pre-existing user data that MUST survive publication untouched
    fs.mkdirSync(path.join(destDir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(destDir, 'data', 'user-keep.txt'), 'keep-me');

    const runPublish = () => spawnSync('pwsh', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(repoRoot, 'scripts', 'build.ps1'),
      '-Mode', 'release', '-SkipCss',
      '-StageDistDir', fakeStage,
      '-OutDir', destDir,
    ], { encoding: 'utf8' });

    // 1. Clean publish succeeds, writes data/.portable, retires journal, preserves user-keep.txt
    const okRun = runPublish();
    assert.equal(okRun.status, 0, `Clean publish failed: ${okRun.stderr || okRun.stdout}`);
    assert.equal(fs.existsSync(path.join(destDir, 'data', '.portable')), true);
    assert.equal(fs.existsSync(path.join(destDir, '.swap-journal.json')), false);
    assert.equal(fs.readFileSync(path.join(destDir, 'data', 'user-keep.txt'), 'utf8'), 'keep-me');

    // 2. Pre-existing unresolved .swap-journal.json -> MUST refuse publication and keep journal intact!
    const sentinelJournal = JSON.stringify({ status: 'incomplete-rollback', stageId: 'prior123' });
    fs.writeFileSync(path.join(destDir, '.swap-journal.json'), sentinelJournal);
    const blockedJournal = runPublish();
    assert.notEqual(blockedJournal.status, 0, 'Must refuse publication when prior .swap-journal.json exists');
    assert.equal(fs.readFileSync(path.join(destDir, '.swap-journal.json'), 'utf8'), sentinelJournal, 'Existing journal must remain untouched');
    fs.unlinkSync(path.join(destDir, '.swap-journal.json'));

    // 3. Denied .portable marker creation (directory collision) -> refuses BEFORE swapping chrome-band.exe!
    fs.writeFileSync(path.join(fakeStage, 'chrome-band.exe'), Buffer.alloc(1048576 + 16, 0x5A)); // New version 'Z'
    fs.unlinkSync(path.join(destDir, 'data', '.portable'));
    fs.mkdirSync(path.join(destDir, 'data', '.portable')); // Directory blocks file marker creation
    const blockedMarker = runPublish();
    assert.notEqual(blockedMarker.status, 0, 'Must fail when .portable marker cannot be created');
    const liveExeFirstByte = fs.readFileSync(path.join(destDir, 'chrome-band.exe'))[0];
    assert.equal(liveExeFirstByte, 0x41, 'Prior chrome-band.exe must remain untouched when marker creation fails before activation');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

// ── v4 M03: Truthful Bookmark Quarantine Approval ────────────────────────────
await test('v4 M03: confirmLargeBookmarkRemoval rejects empty token, reports disconnected/changed-set/rejected truthfully, and UI checks res.ok === true', async () => {
  const mainSrc = fs.readFileSync(path.join(backendDir, 'main.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(frontendDir, 'app.js'), 'utf8');

  // Verify backend never silently substitutes q.deletionHash when caller supplies empty token
  assert.equal(mainSrc.includes('approvalToken || q?.deletionHash'), false, 'Backend must never substitute stored deletionHash for empty caller token');
  assert.ok(mainSrc.includes('disconnected: true'), 'Backend must report disconnected separately');
  assert.ok(appSrc.includes('if (res?.ok === true)'), 'Frontend must verify res?.ok === true before closing dialog & showing success toast');

  // Exercise all 4 sync outcomes directly through ChromeBandDB + ExtensionBridge
  const db = new ChromeBandDB(':memory:');
  const bridge = new ExtensionBridge({ db });
  const ws = attachTestProfile(bridge, 'P1');
  const fullTree = [{
    id: '0',
    children: [{
      id: '1',
      parentId: '0',
      title: 'Bar',
      children: Array.from({ length: 12 }, (_, i) => ({ id: String(100 + i), parentId: '1', title: `B${i}`, url: `https://example.org/${i}` })),
    }],
  }];
  db.syncChromeBookmarkTree(fullTree, { ownerProfileId: 'P1' });

  // Trigger quarantine (large removal: 12 -> 2 bookmarks)
  const smallTree = [{
    id: '0',
    children: [{
      id: '1',
      parentId: '0',
      title: 'Bar',
      children: [
        { id: '100', parentId: '1', title: 'B0', url: 'https://example.org/0' },
        { id: '101', parentId: '1', title: 'B1', url: 'https://example.org/1' },
      ],
    }],
  }];
  bridge.callExtension = async (op) => (op === 'bookmarks.getTree' ? smallTree : {});
  const q1 = await bridge.syncBookmarksFull();
  assert.equal(q1.quarantined, true);
  const hash1 = q1.deletionHash || JSON.parse(db.getSetting('bookmark_quarantine_json')).deletionHash;
  assert.ok(hash1, 'Quarantine must emit a deletionHash');

  // 1. Disconnected bridge returns null -> not applied
  bridge._handleWsClose(ws);
  assert.equal(await bridge.syncBookmarksFull({ approvalToken: hash1 }), null);

  // 2. Reconnect + wrong/changed token -> quarantined (not applied!)
  attachTestProfile(bridge, 'P1');
  bridge.callExtension = async (op) => (op === 'bookmarks.getTree' ? smallTree : {});
  const changedRes = await bridge.syncBookmarksFull({ approvalToken: 'wrong-hash' });
  assert.equal(changedRes.quarantined, true);

  // 3. Reconnect + malformed tree -> rejected (not applied!)
  bridge.callExtension = async (op) => (op === 'bookmarks.getTree' ? [{ id: '1' }] : {});
  const rejRes = await bridge.syncBookmarksFull({ approvalToken: hash1 });
  assert.equal(rejRes.rejected, true);

  // 4. Reconnect + exact displayed token + valid tree -> applied!
  bridge.callExtension = async (op) => (op === 'bookmarks.getTree' ? smallTree : {});
  const okRes = await bridge.syncBookmarksFull({ approvalToken: hash1 });
  assert.equal(okRes.ok, true);
  assert.ok(!okRes.quarantined);
  assert.ok(!okRes.rejected);
  assert.equal(db.listItems({ space: 'bookmark' }).length, 2);
  db.close();
});

// ── v4 M04: Atomic Single-Flight Startup Initialization & Cleanup ────────────
await test('v4 M04: single-flight initializer shares concurrent calls, cleans up partial handles on failure, and recovers on retry', async () => {
  // Load createSingleFlightInitializer directly from main.js (pure function, no tjs needed)
  const mainSrc = fs.readFileSync(path.join(backendDir, 'main.js'), 'utf8');
  const startIdx = mainSrc.indexOf('export function createSingleFlightInitializer');
  const endIdx = mainSrc.indexOf('\nfunction isTransientWebViewDisconnect');
  assert.ok(startIdx >= 0, 'createSingleFlightInitializer must exist in main.js');
  const fnEnd = endIdx > startIdx ? endIdx : mainSrc.indexOf('\nasync function cleanupInitContext', startIdx);
  const helperSrc = mainSrc.slice(startIdx, fnEnd);
  const { createSingleFlightInitializer } = await import('data:text/javascript;base64,' + Buffer.from(helperSrc).toString('base64'));

  // 1. Simultaneous callers share one build; first-open failure cleans up partial handles & retries cleanly!
  let buildCount = 0;
  let dbClosed = 0;
  let bridgeStopped = 0;
  let published = null;

  const init = createSingleFlightInitializer({
    async build(ctx) {
      buildCount++;
      ctx.db = { close: () => { dbClosed++; } };
      await new Promise((r) => setTimeout(r, 15));
      if (buildCount === 1) {
        ctx.bridge = { stop: async () => { bridgeStopped++; } };
        throw new Error('Bridge port bind failed');
      }
      ctx.bridge = { stop: async () => { bridgeStopped++; } };
    },
    publish(ctx) {
      published = ctx;
    },
    async cleanup(ctx) {
      await ctx.bridge?.stop?.();
      ctx.db?.close?.();
    },
  });

  // Two simultaneous callers during failing startup -> both reject, ONE build ran, BOTH partial handles cleaned, nothing published!
  const [r1, r2] = await Promise.allSettled([init.ensure(), init.ensure()]);
  assert.equal(r1.status, 'rejected');
  assert.equal(r2.status, 'rejected');
  assert.equal(buildCount, 1);
  assert.equal(dbClosed, 1, 'Partially opened DB must be closed on bridge startup failure');
  assert.equal(bridgeStopped, 1, 'Partially started bridge must be stopped on failure');
  assert.equal(published, null, 'Globals must NOT be published on failed init');
  assert.equal(init.isReady(), false);

  // Subsequent simultaneous callers retry cleanly and share ONE successful startup!
  await Promise.all([init.ensure(), init.ensure()]);
  assert.equal(buildCount, 2);
  assert.equal(init.isReady(), true);
  assert.ok(published?.db && published?.bridge);

  // Already-ready fast path does not rebuild
  await init.ensure();
  assert.equal(buildCount, 2);
});

// ── v4 L01: Shared Zoom Lock Policy Across Main & Reader Windows ─────────────
await test('v4 L01: shared zoom-lock.js applies consistent policy to main & reader windows, preserves normal scroll/nav, surfaces setZoom errors, and eliminates duplication', async () => {
  const appSrc = fs.readFileSync(path.join(frontendDir, 'app.js'), 'utf8');
  const readerSrc = fs.readFileSync(path.join(frontendDir, 'reader.js'), 'utf8');
  const readerHtml = fs.readFileSync(path.join(frontendDir, 'reader.html'), 'utf8');

  assert.equal(appSrc.includes('function lockScreenZoom'), false, 'app.js must not duplicate lockScreenZoom');
  assert.equal(readerSrc.includes('function lockScreenZoom'), false, 'reader.js must not duplicate lockScreenZoom');
  assert.ok(appSrc.includes("from './zoom-lock.js'"));
  assert.ok(readerSrc.includes("from './zoom-lock.js'"));
  assert.ok(readerHtml.includes('id="fontDecBtn"') && readerHtml.includes('id="fontIncBtn"'), 'Reader must retain A-/A+ text-size controls');

  for (const kind of ['main', 'reader']) {
    const listeners = new Map();
    const vvListeners = new Map();
    const fakeWin = {
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        listeners.set(type, (listeners.get(type) || []).filter((x) => x !== fn));
      },
      visualViewport: {
        scale: 1,
        addEventListener(type, fn) { vvListeners.set(type, fn); },
        removeEventListener(type) { vvListeners.delete(type); },
      },
    };
    let zoomCalls = 0;
    const nativeErrors = [];
    const handle = installZoomLock({
      windowKind: kind,
      targetWindow: fakeWin,
      nativeWin: {
        setZoom(z) {
          zoomCalls++;
          assert.equal(z, 1);
          return zoomCalls === 1 ? Promise.reject(new Error('unsupported')) : Promise.resolve();
        },
      },
      onNativeZoomError: (err) => nativeErrors.push(err),
    });

    await new Promise((r) => setTimeout(r, 5));
    assert.equal(nativeErrors.length, 1, `${kind}: native setZoom error must be surfaced once`);
    assert.equal(handle.policy.lockVisualViewport, true);

    // Ctrl+Wheel prevented; normal wheel NOT prevented
    const ctrlWheel = { ctrlKey: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    const plainWheel = { ctrlKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    listeners.get('wheel')[0](ctrlWheel);
    listeners.get('wheel')[0](plainWheel);
    assert.equal(ctrlWheel.defaultPrevented, true);
    assert.equal(plainWheel.defaultPrevented, false, 'Normal scrolling must remain usable');

    // Ctrl+0 & NumpadAdd prevented; ArrowDown & Tab NOT prevented
    assert.equal(isZoomShortcutEvent({ ctrlKey: true, key: '0', code: 'Digit0' }), true);
    assert.equal(isZoomShortcutEvent({ ctrlKey: true, key: '+', code: 'NumpadAdd' }), true);
    assert.equal(isZoomShortcutEvent({ ctrlKey: false, key: 'ArrowDown', code: 'ArrowDown' }), false);

    // VisualViewport scale drift triggers resetNativeZoom in BOTH main & reader!
    const beforeVv = zoomCalls;
    fakeWin.visualViewport.scale = 1.25;
    vvListeners.get('resize')();
    assert.equal(zoomCalls, beforeVv + 1, `${kind}: visualViewport resize must reset zoom`);

    handle.dispose();
    assert.equal(listeners.get('wheel').length, 0);
  }
});

// ── v0.8.5: Title Bar CPU/System/Chrome RAM Telemetry & Live Card Removal ────
await test('v0.8.5 title bar telemetry: samples CPU % & used System RAM, formats OS title bar, removes Live RAM card, and keeps Discard on Live sub-toolbar', async () => {
  // 1. formatWindowTitleTelemetry formatting across normal, access-denied, and unavailable states
  assert.equal(
    formatWindowTitleTelemetry({
      available: true,
      privateGiB: 1.842,
      cpuAvailable: true,
      cpuPercent: 7.4,
      usedSystemGiB: 14.23,
      totalSystemGiB: 31.88,
    }),
    'Chrome-Band — Chr 1.84 GB · CPU 7% · RAM 14.2/32 GB'
  );
  assert.equal(
    formatWindowTitleTelemetry({
      available: false,
      status: 'access-denied',
      cpuAvailable: true,
      cpuPercent: 21.6,
      usedSystemGiB: 9.0,
      totalSystemGiB: 16.0,
    }),
    'Chrome-Band — Chr -- · CPU 22% · RAM 9.0/16 GB'
  );
  assert.equal(formatWindowTitleTelemetry(null), 'Chrome-Band');

  // 2. renderLiveTabsView no longer embeds #liveChromeRamCard inside the Live tab content!
  const fakeMem = { available: true, status: 'ok', sampledCount: 4, privateGiB: 2.1, workingSetGiB: 2.6, totalSystemGiB: 32 };
  const htmlDisconnected = renderLiveTabsView({ connected: false, tabs: [] }, '', 47821, { chromeMemory: fakeMem });
  const htmlConnected = renderLiveTabsView(
    { connected: true, windows: [{ id: 1 }], groups: [], tabs: [{ id: 10, windowId: 1, title: 'Docs', url: 'https://example.org', domain: 'example.org' }] },
    '',
    47821,
    { chromeMemory: fakeMem }
  );
  assert.equal(htmlDisconnected.includes('liveChromeRamCard'), false, 'Disconnected Live view must not render liveChromeRamCard');
  assert.equal(htmlConnected.includes('liveChromeRamCard'), false, 'Connected Live view must not render liveChromeRamCard');

  // Verify app.js keeps Zzz Discard on Live sub-toolbar and polls across all tabs
  const appSrc = fs.readFileSync(path.join(frontendDir, 'app.js'), 'utf8');
  assert.ok(appSrc.includes('data-action="freeze-inactive-tabs"'), 'Live sub-toolbar must expose Zzz Discard action');
  assert.equal(appSrc.includes("state.view !== 'live' || document.hidden"), false, 'Title bar memory poller must run across all tabs');
  assert.ok(appSrc.includes('formatWindowTitleTelemetry(mem)'), 'app.js must push telemetry to native window title');

  // 3. ChromeMemoryMonitor computes exact GetSystemTimes CPU % delta & GlobalMemoryStatusEx used physical RAM
  const memSrc = fs
    .readFileSync(path.join(backendDir, 'chrome-memory.js'), 'utf8')
    .replace("import { dlopen } from 'tjs:ffi';", 'const dlopen = () => { throw new Error("stub"); };');
  const { ChromeMemoryMonitor } = await import('data:text/javascript;base64,' + Buffer.from(memSrc).toString('base64'));

  let cpuTickStep = 0;
  const cpuFrames = [
    // Frame 0 (baseline): idle=1000, kernel=1500 (1000 idle + 500 busy kernel), user=500 -> total=2000
    { idle: 1000n, kernel: 1500n, user: 500n },
    // Frame 1 (+1000 total ticks: +750 idle, +900 kernel [750 idle + 150 busy], +100 user -> busy=250 / 1000 = 25.0%)
    { idle: 1750n, kernel: 2400n, user: 600n },
  ];
  const writeFt = (buf, val) => {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    dv.setUint32(0, Number(val & 0xffffffffn), true);
    dv.setUint32(4, Number((val >> 32n) & 0xffffffffn), true);
  };

  const mon = new ChromeMemoryMonitor();
  mon.available = true;
  mon.kernel32 = {
    symbols: {
      CreateToolhelp32Snapshot: () => 55,
      Process32First: () => 0,
      Process32Next: () => 0,
      OpenProcess: () => 0,
      K32GetProcessMemoryInfo: () => 0,
      CloseHandle: () => 1,
      GlobalMemoryStatusEx: (buf) => {
        const dv = new DataView(buf.buffer);
        dv.setUint32(4, 45, true); // 45% load
        dv.setBigUint64(8, 32n * 1024n * 1024n * 1024n, true); // 32 GiB total
        dv.setBigUint64(16, 18n * 1024n * 1024n * 1024n, true); // 18 GiB avail -> 14 GiB used
        return 1;
      },
      GetSystemTimes: (idleB, kernB, userB) => {
        const f = cpuFrames[Math.min(cpuTickStep++, cpuFrames.length - 1)];
        writeFt(idleB, f.idle);
        writeFt(kernB, f.kernel);
        writeFt(userB, f.user);
        return 1;
      },
    },
  };
  // Prime baseline frame 0, then sample frame 1
  mon._readRawCpuTimes();
  const snap = mon.sample({ force: true });
  assert.equal(snap.available, true);
  assert.equal(snap.status, 'no-processes');
  assert.equal(snap.totalSystemGiB, 32);
  assert.equal(snap.usedSystemGiB, 14);
  assert.equal(snap.availSystemGiB, 18);
  assert.equal(snap.systemMemoryLoadPercent, 45);
  assert.equal(snap.cpuAvailable, true);
  assert.equal(snap.cpuPercent, 25);
});

// ── v0.8.5: Chrome Extension Bookmark Create Suppression, Storage Pruning & Audible Snapshot ─
await test('v0.8.5 extension: suppresses redundant tree push on desktop bookmarks.create, preserves concurrent user creates, prunes restore storage, and tracks audible updates', async () => {
  const bgSrc = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');
  const sessionStore = {};
  const listeners = { bookmarkCreated: [], tabUpdated: [] };
  const sentMessages = [];
  let simulateConcurrentUserCreate = false;

  const mkListener = (bucket = null) => ({
    addListener(fn) {
      if (bucket) bucket.push(fn);
    },
  });

  const fakeChrome = {
    storage: {
      session: {
        get: async (query) => {
          if (query === null) return { ...sessionStore };
          const out = {};
          for (const [k, def] of Object.entries(query || {})) {
            out[k] = Object.prototype.hasOwnProperty.call(sessionStore, k) ? sessionStore[k] : def;
          }
          return out;
        },
        set: async (obj) => { Object.assign(sessionStore, obj); },
        remove: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionStore[k];
        },
      },
      local: { get: async (d) => d, set: async () => {} },
    },
    action: { setBadgeText: async () => {}, setBadgeTextColor: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    alarms: { create() {}, onAlarm: mkListener() },
    commands: { onCommand: mkListener() },
    runtime: { onInstalled: mkListener(), onStartup: mkListener(), onMessage: mkListener(), getManifest: () => ({ version: '0.8.5' }), getURL: (p) => p },
    bookmarks: {
      onCreated: mkListener(listeners.bookmarkCreated),
      onChanged: mkListener(),
      onMoved: mkListener(),
      onRemoved: mkListener(),
      onChildrenReordered: mkListener(),
      onImportEnded: mkListener(),
      getTree: async () => [{ id: '0', children: [{ id: '1', title: 'Bar', children: [] }] }],
      create: async (args) => {
        const created = { id: '555', parentId: args.parentId || '1', title: args.title || '', url: args.url };
        // Chrome fires onCreated BEFORE bookmarks.create promise resolves!
        for (const fn of listeners.bookmarkCreated) fn('555', created);
        if (simulateConcurrentUserCreate) {
          for (const fn of listeners.bookmarkCreated) fn('999', { id: '999', parentId: '1', title: 'Concurrent User Bookmark' });
        }
        return created;
      },
    },
    windows: { getAll: async () => [{ id: 1, focused: true, incognito: false, type: 'normal' }] },
    tabs: {
      onCreated: mkListener(),
      onUpdated: mkListener(listeners.tabUpdated),
      onRemoved: mkListener(),
      onMoved: mkListener(),
      onActivated: mkListener(),
      onAttached: mkListener(),
      onDetached: mkListener(),
      query: async () => [{ id: 7, windowId: 1, index: 0, title: 'Music', url: 'https://music.example/', audible: true }],
    },
    tabGroups: { onCreated: mkListener(), onUpdated: mkListener(), onRemoved: mkListener(), query: async () => [] },
  };

  const ctx = vm.createContext({
    chrome: fakeChrome, console, URL, Set, Map, TextDecoder, TextEncoder, Uint8Array, AbortController,
    setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto,
    fetch: async () => new Response('', { status: 200 }),
    WebSocket: class FakeWS { constructor() { this.readyState = 1; } close() {} send() {} },
  });
  vm.runInContext(`${bgSrc}\nglobalThis.__cbExtTest = { handleRpcCall, pruneRestoreOpStorage, setConnected: (v) => { connected = v; } };`, ctx);
  await new Promise((r) => setTimeout(r, 20));
  ctx.__cbExtTest.setConnected(true);
  ctx.sendJson = (m) => sentMessages.push(m);

  // 1. Desktop bookmarks.create alone must NOT trigger redundant bookmarks.tree push!
  await ctx.__cbExtTest.handleRpcCall({ id: 'c1', action: 'bookmarks.create', payload: { parentId: '1', title: 'FromApp', url: 'https://app.example/' } });
  await new Promise((r) => setTimeout(r, 240));
  assert.equal(sentMessages.filter((m) => m.type === 'bookmarks.tree').length, 0, 'Desktop bookmarks.create must not trigger redundant bookmarks.tree push');

  // 2. Concurrent foreign user bookmark create DURING desktop bookmarks.create MUST trigger bookmarks.tree push!
  simulateConcurrentUserCreate = true;
  await ctx.__cbExtTest.handleRpcCall({ id: 'c2', action: 'bookmarks.create', payload: { parentId: '1', title: 'FromApp2', url: 'https://app2.example/' } });
  await new Promise((r) => setTimeout(r, 240));
  assert.equal(sentMessages.filter((m) => m.type === 'bookmarks.tree').length, 1, 'Concurrent user create in Chrome must still push bookmarks.tree');

  // 3. pruneRestoreOpStorage evicts >6h expired keys and caps retained checkpoints at 20!
  const now = Date.now();
  sessionStore.cb_restore_op_expired = { createdAt: now - 7 * 3600 * 1000 };
  for (let i = 0; i < 25; i++) {
    sessionStore[`cb_restore_op_recent_${String(i).padStart(2, '0')}`] = { createdAt: now - i * 1000 };
  }
  sessionStore.unrelated_key = 'keep';
  await ctx.__cbExtTest.pruneRestoreOpStorage(fakeChrome.storage.session);
  const remainingRestoreKeys = Object.keys(sessionStore).filter((k) => k.startsWith('cb_restore_op_'));
  assert.equal(remainingRestoreKeys.includes('cb_restore_op_expired'), false, 'Expired restore checkpoint must be pruned');
  assert.equal(remainingRestoreKeys.length, 20, 'Retained restore checkpoints must be capped at 20');
  assert.equal(sessionStore.unrelated_key, 'keep');

  // 4. tabs.onUpdated with audible change triggers tabs.snapshot!
  const beforeSnaps = sentMessages.filter((m) => m.type === 'tabs.snapshot').length;
  for (const fn of listeners.tabUpdated) fn(7, { audible: true });
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(sentMessages.filter((m) => m.type === 'tabs.snapshot').length, beforeSnaps + 1, 'Audible state change must push live tabs.snapshot');
});

console.log(`\nALL ${passed} REVIEW REGRESSION TESTS PASSED!`);
