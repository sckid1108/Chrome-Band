// End-to-end WebView2 + txiki.js integration suite powered by TinyJS v0.85.0 (`tinyjs test`).
// Launches the real Chrome-Band desktop app with an isolated temporary data folder,
// exercises live UI navigation, Inbox folder/link persistence across restarts, and native window PNG snapshots.
import assert from 'tjs:assert';

test('boots Chrome-Band in isolated portable data dir, renders tabs, persists Inbox CRUD across restart, and captures window PNG snapshot', async ({ launch }) => {
  const sharedDataDir = await tjs.makeTempDir(tjs.tmpDir + '/chromeband-e2e-XXXXXX');
  try {
    // 1. First launch: verify isolated DB path, live tab switching, Inbox CRUD, and v0.85.0 native window snapshot
    const app1 = await launch({ data: sharedDataDir });
    const win1 = await app1.window('main');

    const boot = await app1.call('bootstrap');
    assert.equal(boot.settings.appVersion, '0.8.7');
    assert.ok(
      boot.dataDir.replace(/\\/g, '/').includes(sharedDataDir.replace(/\\/g, '/')),
      `Expected isolated test dataDir inside ${sharedDataDir}, got ${boot.dataDir}`
    );

    // Switch to Inbox tab in the real WebView2 window and create a folder + link
    await win1.click('button[data-view="inbox"]');
    await win1.waitFor('Unsorted');

    const folder = await app1.call('createFolder', { space: 'inbox', name: 'Power Design' });
    assert.ok(folder?.id);
    const created = await app1.call('createInboxItem', {
      url: 'https://ee.example.org/mosfet-gate-drive',
      title: 'MOSFET Gate Drive Notes',
      folderId: folder.id,
      tags: ['mosfet'],
    });
    assert.ok(created?.item?.id);

    // Expand folder or search to verify WebView2 renders the new link
    await win1.type('#searchInput', 'MOSFET Gate Drive');
    await win1.waitFor('MOSFET Gate Drive Notes');

    // Capture a native PNG snapshot via TinyJS v0.85.0 win.snapshot() & api.captureDiagnosticSnapshot
    const diagShot = await app1.call('captureDiagnosticSnapshot', { windowId: 'main', reveal: false });
    assert.equal(diagShot.ok, true);
    assert.ok(diagShot.width >= 300, `Expected snapshot width >= 300, got ${diagShot.width}`);
    assert.ok(diagShot.height >= 400, `Expected snapshot height >= 400, got ${diagShot.height}`);
    const shotStat = await tjs.stat(diagShot.path);
    assert.ok(shotStat.size > 1024, 'Snapshot PNG file must be non-empty on disk');

    await app1.quit();

    // 2. Second launch against the same data folder: verify SQLite WAL durability across full app restart!
    const app2 = await launch({ data: sharedDataDir });
    const win2 = await app2.window('main');
    const boot2 = await app2.call('bootstrap');
    assert.equal(boot2.inboxFolders.some((f) => f.name === 'Power Design'), true);
    assert.equal(boot2.inboxItems.some((i) => i.title === 'MOSFET Gate Drive Notes'), true);

    await win2.click('button[data-view="inbox"]');
    await win2.waitFor('Power Design');
    await app2.quit();
  } finally {
    await tjs.remove(sharedDataDir, { recursive: true }).catch(() => {});
  }
});
