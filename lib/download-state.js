// ============================================
// Media Collector — Download state model & pure selection/lifecycle helpers
// Shared by background service worker, gallery page, and Node tests.
// ============================================
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MediaCollectorDownloadState = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STATES = Object.freeze({
    COLLECTED: 'collected',
    DOWNLOADING: 'downloading',
    DOWNLOADED: 'downloaded',
    FAILED: 'failed'
  });

  const VALID_STATES = new Set(Object.values(STATES));

  function normalizeDownloadState(state) {
    return VALID_STATES.has(state) ? state : STATES.COLLECTED;
  }

  function getDownloadState(item) {
    return normalizeDownloadState(item && item.downloadState);
  }

  // Migration + backward compatibility for items stored before download states existed.
  // Collection status is represented separately (collectionStatus/collectedAt); download
  // status lives only in downloadState.
  function normalizeItem(item) {
    if (!item || typeof item !== 'object') return item;
    const out = Object.assign({}, item);
    out.collectionStatus = 'collected';
    out.downloadState = normalizeDownloadState(item.downloadState);
    return out;
  }

  function canStartDownload(item) {
    if (!item) return { allowed: false, reason: 'item_not_found' };
    const state = getDownloadState(item);
    if (state === STATES.DOWNLOADING) return { allowed: false, reason: 'already_downloading' };
    if (state === STATES.DOWNLOADED) return { allowed: false, reason: 'already_downloaded' };
    return { allowed: true, reason: null };
  }

  // Builds a patch for an item download-state transition. Callers must use this
  // together with canStartDownload / browser lifecycle outcomes so a requested
  // download is never treated as completed.
  function buildDownloadPatch(current, nextState, meta = {}) {
    const from = normalizeDownloadState(typeof current === 'string' ? current : (current && current.downloadState));
    const to = normalizeDownloadState(nextState);
    const at = Number.isFinite(meta.at) ? meta.at : null;
    const patch = { downloadState: to };

    if (to === STATES.DOWNLOADING) {
      patch.downloadError = null;
      patch.downloadedAt = null;
      if (meta.requestedAt != null) patch.downloadRequestedAt = meta.requestedAt;
      if (meta.downloadId != null) patch.downloadId = meta.downloadId;
    } else if (to === STATES.DOWNLOADED) {
      patch.downloadError = null;
      patch.downloadPendingStart = false;
      patch.downloadedAt = meta.downloadedAt != null ? meta.downloadedAt : at;
      if (meta.downloadId != null) patch.downloadId = meta.downloadId;
    } else if (to === STATES.FAILED) {
      patch.downloadPendingStart = false;
      patch.downloadedAt = null;
      patch.downloadError = meta.error ? String(meta.error) : 'download_failed';
      patch.downloadFailedAt = at;
    } else {
      patch.downloadError = null;
      patch.downloadPendingStart = false;
      patch.downloadedAt = null;
      if (meta.downloadId != null) patch.downloadId = meta.downloadId;
    }

    // Keep from referenced for callers/tests that inspect transition metadata.
    void from;
    return patch;
  }

  function stripVolatileQuery(rawUrl) {
    if (!rawUrl) return '';
    try {
      const u = new URL(rawUrl);
      ['range', 'bytestart', 'byteend'].forEach((p) => u.searchParams.delete(p));
      return u.toString();
    } catch {
      return String(rawUrl).split('#')[0];
    }
  }

  function getMediaDedupeKeys(item) {
    const keys = [];
    const add = (k) => { if (k && !keys.includes(k)) keys.push(k); };
    if (!item || typeof item !== 'object') return keys;
    if (item.id != null) add('id:' + item.id);
    const canonical = item.canonicalMediaKey || item.identityKey;
    if (canonical) add('canonical:' + canonical);
    if (item.assetId != null && item.platform) add('asset:' + item.platform + ':' + item.assetId);
    const url = stripVolatileQuery(item.videoUrl || item.url);
    if (url && /^(https?:|blob:|data:)/i.test(url)) add('url:' + url);
    return keys;
  }

  // Determines which gallery items belong in a ZIP export:
  // - Collected items are eligible.
  // - Failed items are eligible for retry (existing retry behavior).
  // - Downloading items are excluded (not completed; active download in progress).
  // - Downloaded items are excluded.
  // - Duplicate media (same id / canonical identity / URL) is included at most once.
  function planZipSelection(items) {
    const eligible = [];
    const excluded = [];
    const duplicates = [];
    const seen = new Set();

    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item !== 'object') continue;
      const keys = getMediaDedupeKeys(item);
      const duplicateOf = keys.find((k) => seen.has(k));
      if (duplicateOf) {
        duplicates.push({ item, reason: 'duplicate', key: duplicateOf });
        excluded.push({ item, reason: 'duplicate' });
        continue;
      }
      keys.forEach((k) => seen.add(k));

      const state = getDownloadState(item);
      if (state === STATES.DOWNLOADED) {
        excluded.push({ item, reason: 'downloaded' });
        continue;
      }
      if (state === STATES.DOWNLOADING) {
        excluded.push({ item, reason: 'downloading' });
        continue;
      }
      eligible.push(item);
    }

    return { eligible, excluded, duplicates };
  }

  function selectZipEligibleItems(items) {
    return planZipSelection(items).eligible;
  }

  function getDownloadStateCounts(items) {
    const counts = {
      total: 0,
      collected: 0,
      downloading: 0,
      downloaded: 0,
      failed: 0
    };
    for (const item of Array.isArray(items) ? items : []) {
      if (!item) continue;
      counts.total++;
      counts[getDownloadState(item)]++;
    }
    return counts;
  }

  // Applies a Chrome download lifecycle outcome (complete/interrupted) to an
  // operation record and returns item patches. The operation is removed from the
  // returned operations map. Items still referenced by another active operation
  // are only finalized once all of their operations finish.
  function finalizeDownloadOperation(items, operations, downloadId, outcome) {
    const key = String(downloadId);
    const ops = operations && typeof operations === 'object' ? operations : {};
    const op = ops[key];
    if (!op) return null;

    const nextOps = Object.assign({}, ops);
    delete nextOps[key];

    const succeeded = outcome && outcome.state === 'complete';
    const at = outcome && Number.isFinite(outcome.at) ? outcome.at : null;
    const error = outcome && outcome.error
      ? String(outcome.error)
      : (succeeded ? null : 'interrupted');

    const stillActive = new Set();
    Object.values(nextOps).forEach((other) => {
      if (!other || !Array.isArray(other.itemIds)) return;
      other.itemIds.forEach((id) => stillActive.add(id));
    });

    const patches = {};
    const itemIds = Array.isArray(op.itemIds) ? op.itemIds : [];
    for (const itemId of itemIds) {
      const item = Array.isArray(items) ? items.find((it) => it && it.id === itemId) : null;
      if (!item) continue;
      // Another browser download for the same item is still in flight: keep
      // it Downloading unless this outcome already failed (e.g. fallback track).
      if (stillActive.has(itemId) && succeeded) continue;
      // A partial failure (one of multiple tracks) must not be overwritten by
      // a later completion of another track.
      if (succeeded && getDownloadState(item) === STATES.FAILED) continue;
      if (succeeded) {
        patches[itemId] = buildDownloadPatch(item.downloadState, STATES.DOWNLOADED, {
          at,
          downloadId: Number(downloadId)
        });
      } else {
        patches[itemId] = buildDownloadPatch(item.downloadState, STATES.FAILED, {
          at,
          error,
          downloadId: Number(downloadId)
        });
      }
    }

    return { operation: op, operations: nextOps, patches };
  }

  return {
    STATES,
    normalizeDownloadState,
    getDownloadState,
    normalizeItem,
    canStartDownload,
    buildDownloadPatch,
    getMediaDedupeKeys,
    planZipSelection,
    selectZipEligibleItems,
    getDownloadStateCounts,
    finalizeDownloadOperation
  };
});
