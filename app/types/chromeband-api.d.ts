// TinyJS v0.85.0 Typed RPC & Event Registries for Chrome-Band
// Automatically picked up by jsconfig.json across frontend and backend editors.

interface TinyEventRegistry {
  'live-tabs': Record<string, any>;
  'data-changed': { scope: string; at: number };
  'dock-changed': { mode: string; style: string; width: number; appBarSupported: boolean };
  'element-picked': { selector: string; sampleText: string; url: string; cancelled: boolean };
  'scanner-alert': {
    itemId: string;
    title: string;
    url: string;
    soundEnabled: boolean;
    soundName: string;
    isSnooze?: boolean;
  };
  'reader-load': {
    itemId: string;
    tab?: string;
    autoSummarize?: boolean;
    theme: string;
    ai: Record<string, any>;
  };
  'ai-settings-changed': {
    provider: 'online' | 'offline' | 'off';
    autoFallback: boolean;
    summaryType: string;
    summaryLength: string;
    offlineModel: string;
  };
  'offline-ai-request': { reqId: string; task: string; payload: Record<string, any> };
}

interface TinyApiRegistry {
  bootstrap(params?: Record<string, any>): Record<string, any>;
  getScopedState(params?: { scopes?: string[] | string }): { full: boolean; data?: any; patch?: any };
  getSessionDetails(params: { id: string }): Record<string, any>;
  focusLiveTab(params: { tabId: number; windowId?: number }): Record<string, any>;
  closeLiveTab(params: { tabId: number }): Record<string, any>;
  closeLiveTabsBatch(params: { tabIds: number[] }): Record<string, any>;
  discardLiveTab(params: { tabId: number }): Record<string, any>;
  discardLiveTabsBatch(params: { tabIds: number[] }): Record<string, any>;
  getChromeMemory(params?: { force?: boolean }): Record<string, any>;
  freezeInactiveLiveTabs(params?: { operationId?: string | null }): Record<string, any>;
  stashLiveTab(params: {
    tabId: number;
    closeAfter?: boolean;
    folderId?: string | null;
    note?: string;
    tags?: string[];
  }): Record<string, any>;
  stashLiveTabsBatch(params: {
    tabIds: number[];
    closeAfter?: boolean;
    folderId?: string | null;
    note?: string;
    tags?: string[];
  }): Record<string, any>;
  previewDedupeLiveTabs(params?: Record<string, any>): Record<string, any>;
  dedupeLiveTabs(params?: Record<string, any>): Record<string, any>;
  saveLiveWindowSession(params?: {
    windowId?: number | null;
    name?: string;
    closeWindow?: boolean;
  }): Record<string, any>;
  openUrlInChrome(params: { url: string; itemId?: string | null }): Record<string, any>;
  createInboxItem(params: {
    url: string;
    title?: string;
    folderId?: string | null;
    note?: string;
    tags?: string[];
  }): Record<string, any>;
  updateItem(params: Record<string, any>): Record<string, any>;
  deleteItem(params: { id: string }): Record<string, any>;
  moveInboxToBookmarks(params: { itemId: string; folderId?: string | null }): Record<string, any>;
  createBookmark(params: {
    url: string;
    title?: string;
    folderId?: string | null;
    note?: string;
    tags?: string[];
  }): Record<string, any>;
  createFolder(params: {
    space?: 'inbox' | 'bookmark';
    name: string;
    parentId?: string | null;
  }): Record<string, any>;
  renameFolder(params: { id: string; name: string }): Record<string, any>;
  moveFolder(params: { id: string; parentId?: string | null }): Record<string, any>;
  moveBookmark(params: {
    id: string;
    folderId?: string | null;
    beforeItemId?: string | null;
    afterItemId?: string | null;
  }): Record<string, any>;
  deleteFolder(params: { id: string }): Record<string, any>;
  syncBookmarksNow(params?: Record<string, any>): Record<string, any>;
  confirmProfileReplacement(params?: {
    profileId?: string;
    forceDiscardPending?: boolean;
  }): Record<string, any>;
  confirmLargeBookmarkRemoval(params: { approvalToken: string }): Record<string, any>;
  confirmUncertainCreateAssociation(params: {
    id: number | string;
    chromeBookmarkId: string;
    reason?: string;
  }): Record<string, any>;
  requeueReviewedCreate(params: { id: number | string; reason?: string }): Record<string, any>;
  claimLegacyBookmarkArchive(params?: { profileId?: string }): Record<string, any>;
  listSyncQueue(params?: Record<string, any>): Record<string, any>;
  retryFailedSyncOps(params?: Record<string, any>): Record<string, any>;
  dismissSyncOp(params: { id: number | string; reason?: string }): Record<string, any>;
  updatePrivacySettings(params: {
    offlineNoBackgroundNetwork?: boolean;
    thirdPartyFaviconLookup?: boolean;
    backgroundHealthAudit?: boolean;
  }): Record<string, any>;
  restoreSession(params: {
    id: string;
    openInNewWindow?: boolean;
    allowPartialExternal?: boolean;
    operationId?: string | null;
  }): Record<string, any>;
  renameSession(params: { id: string; name: string }): Record<string, any>;
  deleteSession(params: { id: string }): Record<string, any>;
  setTheme(params: { theme: string }): Record<string, any>;
  setHideOnClose(params: { enabled: boolean }): Record<string, any>;
  regeneratePairingToken(params?: Record<string, any>): Record<string, any>;
  setDockMode(params: { mode: string; width?: number }): Record<string, any>;
  setDockStyle(params: { style: string }): Record<string, any>;
  setDockWidth(params: { width: number }): Record<string, any>;
  getWatchConfig(params: { itemId: string }): Record<string, any>;
  saveWatchConfig(params: Record<string, any>): Record<string, any>;
  removeWatchConfig(params: { itemId: string }): Record<string, any>;
  markWatchSeen(params: { itemId: string }): Record<string, any>;
  scanItemNow(params: { itemId: string }): Record<string, any>;
  scanAllNow(params?: Record<string, any>): Record<string, any>;
  runHealthAuditNow(params?: { batchSize?: number }): Record<string, any>;
  setScannerMuted(params: { muted: boolean }): Record<string, any>;
  startElementPicker(params?: { url?: string }): Record<string, any>;
  setSnooze(params: { itemId: string; snoozeUntil: number; autoOpen?: boolean }): Record<string, any>;
  clearSnooze(params: { itemId: string }): Record<string, any>;
  updateQuietHours(params: { enabled?: boolean; start?: string; end?: string }): Record<string, any>;
  openSoundsFolder(params?: Record<string, any>): Record<string, any>;
  openExtensionInstallHelper(params?: Record<string, any>): Record<string, any>;
  listCustomSounds(params?: Record<string, any>): Record<string, any>;
  updateAutoSweepSettings(params: Record<string, any>): Record<string, any>;
  previewAutoSweep(params?: Record<string, any>): Record<string, any>;
  runAutoSweepNow(params?: Record<string, any>): Record<string, any>;
  getItemReaderData(params: { itemId: string }): Record<string, any>;
  openReaderWindow(params: {
    itemId: string;
    tab?: string;
    autoSummarize?: boolean;
  }): Record<string, any>;
  getPendingReaderState(params?: Record<string, any>): Record<string, any>;
  saveReaderWindowSize(params: { width: number; height: number }): Record<string, any>;
  captureItemSnapshot(params: {
    itemId: string;
    background?: boolean;
    allowNetworkInOffline?: boolean;
  }): Record<string, any>;
  openLivePreview(params: { url: string; title?: string }): Record<string, any>;
  compactDatabase(params?: { maxSnapshotsPerItem?: number; maxAgeDays?: number }): Record<string, any>;
  captureDiagnosticSnapshot(params?: { windowId?: string; reveal?: boolean }): {
    ok: boolean;
    path: string;
    width: number;
    height: number;
  };
  openDiagnosticLogs(params?: Record<string, any>): { ok: boolean; logsDir: string; errorLogPath: string };
  setExpandedFolders(params: { space: 'inbox' | 'bookmark'; folderIds: string[] }): Record<string, any>;
  getAiStatus(params?: Record<string, any>): Record<string, any>;
  updateAiSettings(params: Record<string, any>): Record<string, any>;
  resolveOfflineAiRequest(params: {
    reqId: string;
    ok: boolean;
    result?: any;
    error?: string;
  }): Record<string, any>;
  summarizeItem(params: { itemId: string; type?: string; length?: string }): Record<string, any>;
  summarizeDiff(params: { itemId?: string; oldText?: string; newText?: string }): Record<string, any>;
  updateSemanticSettings(params: {
    enabled?: boolean;
    autoFile?: boolean;
    threshold?: number;
  }): Record<string, any>;
  getSemanticIndexData(params?: { includeVectors?: boolean; sinceUpdatedAt?: number }): Record<string, any>;
  saveEmbeddingsBatch(params: { model?: string; entries: any[] }): Record<string, any>;
  clearEmbeddingsIndex(params?: Record<string, any>): Record<string, any>;
}
