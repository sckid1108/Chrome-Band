// Pure Chrome bookmark tree validator and O(N) candidate index.
// Shared by db.js (tree import) and bridge.js (uncertain-create reconciliation) so
// partial/malformed trees are rejected BEFORE any queue transition, binding, or import.

export function validateAndIndexChromeBookmarkTree(treeNodes) {
  if (!Array.isArray(treeNodes) || treeNodes.length === 0) {
    return { ok: false, reason: 'Empty bookmark tree rejected to prevent data loss' };
  }
  const rootNode = treeNodes.find((n) => n && typeof n === 'object' && String(n.id) === '0');
  if (!rootNode || !Array.isArray(rootNode.children) || rootNode.children.length === 0) {
    return {
      ok: false,
      reason: 'Partial or truncated bookmark tree rejected: missing complete root envelope (id "0" with children)',
    };
  }

  const seenAllIds = new Set();
  const incomingFolderIds = new Set();
  const incomingItemIds = new Set();
  const rootIds = new Set(['0']);
  const rootRecords = [];
  const nodes = [];
  const byId = new Map();
  const byKey = new Map();
  let hasStandardChildRoot = false;

  const validate = (node, depth = 0, expectedParentId = null) => {
    if (!node || typeof node !== 'object' || node.id === undefined || node.id === null) {
      return 'Malformed bookmark node missing id';
    }
    const cid = String(node.id);
    if (!cid) return 'Empty Chrome bookmark id';
    if (seenAllIds.has(cid)) return `Duplicate Chrome bookmark id in tree: ${cid}`;
    seenAllIds.add(cid);

    const actualParentId =
      node.parentId !== undefined && node.parentId !== null
        ? String(node.parentId)
        : expectedParentId !== null
          ? String(expectedParentId)
          : '';
    if (
      depth > 0 &&
      expectedParentId !== null &&
      node.parentId !== undefined &&
      node.parentId !== null &&
      String(node.parentId) !== String(expectedParentId)
    ) {
      return `Bookmark node "${cid}" parentId "${node.parentId}" does not match tree parent "${expectedParentId}"`;
    }

    if (node.url !== undefined && node.url !== null && node.url !== '') {
      if (typeof node.url !== 'string') return `Invalid bookmark URL on id ${cid}`;
      if (depth < 2) return `Unexpected bookmark item at root depth (${cid})`;
      incomingItemIds.add(cid);
      const rec = {
        id: cid,
        parentId: actualParentId,
        title: String(node.title || ''),
        url: String(node.url || ''),
        isFolder: false,
        childCount: 0,
      };
      nodes.push(rec);
      byId.set(cid, rec);
      const k = `I|${rec.parentId}|${rec.title.trim()}|${rec.url.trim()}`;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(rec);
    } else {
      if (!Array.isArray(node.children)) {
        return `Partial folder fragment rejected: folder "${cid}" is missing explicit children array`;
      }
      if (cid !== '0') {
        incomingFolderIds.add(cid);
        const folderType = typeof node.folderType === 'string' ? node.folderType : '';
        if (depth === 1) {
          rootIds.add(cid);
          rootRecords.push({ id: cid, folderType, syncing: Boolean(node.syncing) });
          if (
            folderType === 'bookmarks-bar' ||
            folderType === 'other' ||
            cid === '1' ||
            cid === '2'
          ) {
            hasStandardChildRoot = true;
          }
        }
        const rec = {
          id: cid,
          parentId: actualParentId,
          title: String(node.title || ''),
          url: '',
          isFolder: true,
          folderType,
          syncing: Boolean(node.syncing),
          childCount: node.children.length,
        };
        nodes.push(rec);
        byId.set(cid, rec);
        const k = `F|${rec.parentId}|${rec.title.trim()}|`;
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(rec);
      }
      for (const ch of node.children) {
        const err = validate(ch, depth + 1, cid);
        if (err) return err;
      }
    }
    return null;
  };

  for (const root of treeNodes) {
    const err = validate(root, 0, null);
    if (err) return { ok: false, reason: err };
  }
  if (!hasStandardChildRoot) {
    return {
      ok: false,
      reason: 'Incomplete bookmark tree rejected: missing standard root folder (bookmarks-bar/other or "1"/"2") under root "0"',
    };
  }
  const preferredRoot =
    rootRecords.find((r) => r.folderType === 'bookmarks-bar' && r.syncing) ||
    rootRecords.find((r) => r.folderType === 'bookmarks-bar') ||
    rootRecords.find((r) => r.id === '1') ||
    rootRecords.find((r) => r.folderType === 'other' && r.syncing) ||
    rootRecords.find((r) => r.folderType === 'other' || r.id === '2') ||
    rootRecords[0];
  const defaultRootId = preferredRoot ? preferredRoot.id : '1';

  return { ok: true, nodes, byId, byKey, incomingFolderIds, incomingItemIds, rootIds, defaultRootId };
}
