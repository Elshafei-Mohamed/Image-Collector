let images = [];
let selectedIds = new Set();
let lightboxIndex = -1;
const variantSizeCache = new Map();
const preparedMediaCache = new Map(); // key -> { promise }
const previewBlobUrls = new Map(); // item.id -> blob URL
let previewRequestSeq = 0;
let zipInProgress = false;
let processingPendingDownloads = false;
const downloadInFlightLocal = new Set();

const DS = window.MediaCollectorDownloadState;
const DP = window.MediaCollectorDownloadPaths;
const DownloadService = window.MediaCollectorDownloadService;

function getItemDownloadState(item) {
  if (DS) return DS.getDownloadState(item);
  const s = item && item.downloadState;
  return ['collected', 'downloading', 'downloaded', 'failed'].includes(s) ? s : 'collected';
}

function sendBackgroundMessage(payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(payload, (res) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(res == null ? null : res);
      });
    } catch {
      resolve(null);
    }
  });
}

const ICONS = {
  check: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
  close: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  download: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
  preview: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`,
  chevron: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`,
  play: `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>`,
  video: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10 9 15 12 10 15 10 9"/></svg>`,
  spinner: `<svg class="mc-spin" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.2-8.56"/></svg>`,
  retry: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`,
  checkCircle: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>`,
  alert: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`,
  bookmark: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`
};

const DOWNLOAD_STATE_META = {
  collected: { label: 'Collected', icon: 'bookmark', title: 'محفوظ في المعرض — لم يتم تحميله بعد' },
  downloading: { label: 'Downloading', icon: 'spinner', title: 'جاري التحميل...' },
  downloaded: { label: 'Downloaded', icon: 'checkCircle', title: 'تم التحميل بنجاح' },
  failed: { label: 'Failed', icon: 'alert', title: 'فشل التحميل — يمكن إعادة المحاولة' }
};

function getDownloadStateMeta(item) {
  const state = getItemDownloadState(item);
  const meta = DOWNLOAD_STATE_META[state] || DOWNLOAD_STATE_META.collected;
  let title = meta.title;
  if (state === 'failed' && item && item.downloadError) title = `فشل التحميل: ${item.downloadError}`;
  return { state, ...meta, title };
}

function syncLightboxDownloadButton(img) {
  const btn = document.getElementById('lightboxDownload');
  if (!btn || !img) return;
  const state = getItemDownloadState(img);
  const meta = getDownloadStateMeta(img);
  btn.disabled = state === 'downloading' || state === 'downloaded';
  btn.title = meta.title;
  const label = btn.querySelector('span');
  if (label) {
    label.textContent = state === 'downloading'
      ? 'جاري التحميل...'
      : (state === 'downloaded' ? 'تم التحميل' : (state === 'failed' ? 'إعادة المحاولة' : 'تحميل'));
  }
}

function isVideoItem(item) {
  return item && item.type === 'video';
}

function isHlsItem(item) {
  if (!item || !item.url) return false;
  if (item.streamType === 'hls') return true;
  try {
    return new URL(item.url).pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    return /\.m3u8(\?|$)/i.test(item.url);
  }
}

// ---- Universal fetch / validation / preparation helpers ----
const U = window.MediaCollectorUtils;
const Pipeline = window.MediaCollectorPipeline;

function base64ToBytes(b64) {
  const binary = atob(b64 || '');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function isBadForSessionFallback(res) {
  if (!res) return true;
  if (res.status < 200 || res.status >= 300) return true;
  const ct = String(res.contentType || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml') || ct.includes('application/json')) return true;
  if (res.bytes && res.bytes.length > 0 && U) {
    const issue = U.looksLikeHtmlOrChallenge(res.bytes, res.contentType);
    if (issue && res.bytes.length < 1024 * 1024 * 4) return true;
  }
  return false;
}

async function extensionFetchResource(url, headers) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      redirect: 'follow',
      headers: headers || {}
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    const cl = parseInt(res.headers.get('content-length') || '', 10);
    return {
      ok: res.ok,
      status: res.status,
      contentType: res.headers.get('content-type') || '',
      contentLength: Number.isFinite(cl) && cl >= 0 ? cl : null,
      contentEncoding: res.headers.get('content-encoding') || '',
      bytes,
      finalUrl: res.url || url,
      via: 'extension'
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: String(err && err.message ? err.message : err),
      bytes: new Uint8Array(),
      contentType: '',
      contentLength: null,
      via: 'extension'
    };
  }
}

function pageFetchViaBackground(url, item, headers) {
  return new Promise((resolve) => {
    if (!item || item.sourceTabId == null) { resolve(null); return; }
    try {
      chrome.runtime.sendMessage({
        action: 'pageFetchResource',
        tabId: item.sourceTabId,
        url,
        headers: headers || {}
      }, (res) => {
        if (chrome.runtime.lastError || !res) { resolve(null); return; }
        if (res.dataBase64 != null) {
          try {
            resolve({
              ok: Boolean(res.ok),
              status: res.status,
              contentType: res.contentType || '',
              contentLength: Number.isFinite(res.contentLength) ? res.contentLength : null,
              contentEncoding: res.contentEncoding || '',
              bytes: base64ToBytes(res.dataBase64),
              finalUrl: res.finalUrl || url,
              via: 'page'
            });
          } catch (err) {
            resolve({ ok: false, status: 0, error: String(err), bytes: new Uint8Array(), contentType: '', via: 'page' });
          }
        } else {
          resolve({
            ok: false,
            status: res.status || 0,
            error: res.error || 'page fetch failed',
            bytes: new Uint8Array(),
            contentType: '',
            via: 'page'
          });
        }
      });
    } catch (err) {
      resolve(null);
    }
  });
}

async function fetchMediaResource(url, item, opts = {}) {
  const headers = (opts && opts.headers) || {};
  const hasRange = Object.prototype.hasOwnProperty.call(headers, 'Range') || Object.prototype.hasOwnProperty.call(headers, 'range');
  const sessionFirst = item && item.sourceTabId != null && !hasRange &&
    (item.platform === 'tiktok' || item.platform === 'linkedin' || item.requiresPageContext);

  if (sessionFirst) {
    const pageRes = await pageFetchViaBackground(url, item, headers);
    if (pageRes && !isBadForSessionFallback(pageRes)) return pageRes;
    const extRes = await extensionFetchResource(url, headers);
    if (!isBadForSessionFallback(extRes)) return extRes;
    if (pageRes && pageRes.bytes && pageRes.bytes.length > 0) return pageRes;
    return extRes;
  }

  const extRes = await extensionFetchResource(url, headers);
  if (!isBadForSessionFallback(extRes)) return extRes;
  if (item && item.sourceTabId != null) {
    const pageRes = await pageFetchViaBackground(url, item, headers);
    if (pageRes && !isBadForSessionFallback(pageRes)) return pageRes;
    if (pageRes && pageRes.bytes && pageRes.bytes.length > 0) return pageRes;
  }
  return extRes;
}

function invalidatePreparedMedia(item) {
  if (!item) return;
  for (const key of [...preparedMediaCache.keys()]) {
    if (key.startsWith(`${item.id}|`)) preparedMediaCache.delete(key);
  }
  const prevUrl = previewBlobUrls.get(item.id);
  if (prevUrl) {
    URL.revokeObjectURL(prevUrl);
    previewBlobUrls.delete(item.id);
  }
}

function preparedCacheKey(item) {
  return `${item.id}|${item.url}|${item.audioUrl || ''}|${item.streamType || ''}|${item.dashUrl || ''}`;
}

function needsPipelinePreview(item) {
  if (!isVideoItem(item)) return false;
  if (isHlsItem(item)) return true;
  const st = String(item.streamType || '').toLowerCase();
  if (st === 'hls' || st === 'dash' || st === 'separate') return true;
  if (item.dashUrl) return true;
  if (item.audioUrl) return true;
  if (item.isDash && item.hasAudio !== false) return true;
  if (item.platform === 'reddit' && item.hasAudio === true) return true;
  if (item.requiresPageContext) return true;
  if (item.platform === 'tiktok') return true;
  return false;
}

async function requestFreshItem(item) {
  if (!item || item.sourceTabId == null) return null;
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ action: 'resolveFreshItem', item }, (res) => {
        if (chrome.runtime.lastError || !res) { resolve(null); return; }
        if (res.conflict) { resolve(res); return; }
        if (!res.success || !res.item) { resolve(null); return; }
        resolve(res);
      });
    } catch {
      resolve(null);
    }
  });
}

function applyFreshItem(item, freshItem, identitySource) {
  const R = window.MediaCollectorIdentityResolver;
  if (R && typeof R.validatePinnedIdentity === 'function') {
    const check = R.validatePinnedIdentity(item, freshItem);
    if (!check.matches) {
      console.warn('[Media Collector] Refresh identity conflict — keeping pinned collected selection', {
        itemId: item.id,
        platform: item.platform,
        reason: check.reason,
        compared: check.compared,
        freshUrl: R.redactUrl(freshItem.url)
      });
      const err = new Error('Refreshed media identity conflicts with the collected video — refusing to switch candidates');
      err.code = 'IDENTITY_CONFLICT';
      err.conflict = true;
      throw err;
    }
  }
  const oldUrl = item.url;
  const oldAudio = item.audioUrl;
  const oldStream = item.streamType;
  const oldDash = item.dashUrl;
  const patch = {
    url: freshItem.url,
    videoUrl: freshItem.url,
    audioUrl: freshItem.audioUrl || null,
    streamType: freshItem.streamType || item.streamType || 'progressive',
    isDash: freshItem.isDash != null ? Boolean(freshItem.isDash) : Boolean(item.isDash),
    hasAudio: freshItem.hasAudio !== false,
    audioPending: false,
    quality: freshItem.quality || item.quality || null,
    dashUrl: freshItem.dashUrl || null,
    expiresAt: freshItem.expiresAt || (U && U.parseExpiryFromUrl ? U.parseExpiryFromUrl(freshItem.url) : null) || null,
    variants: Array.isArray(freshItem.variants) && freshItem.variants.length ? freshItem.variants : item.variants,
    width: freshItem.width || item.width || null,
    height: freshItem.height || item.height || null,
    duration: freshItem.duration || item.duration || null,
    poster: freshItem.poster || item.poster || null,
    requiresPageContext: freshItem.requiresPageContext != null ? Boolean(freshItem.requiresPageContext) : Boolean(item.requiresPageContext),
    // Preserve the pinned identity fields: enrichment must never replace them.
    identitySource: identitySource || item.identitySource || freshItem.identitySource,
    identityId: item.identityId || freshItem.identityId || null,
    postId: item.postId || freshItem.postId || null,
    mediaId: item.mediaId || freshItem.mediaId || null,
    assetId: item.assetId || freshItem.assetId || null,
    canonicalMediaKey: item.canonicalMediaKey || freshItem.canonicalMediaKey || null,
    permalink: item.permalink || freshItem.permalink || null
  };
  Object.assign(item, patch);
  if (oldUrl !== patch.url || oldAudio !== patch.audioUrl || oldStream !== patch.streamType || oldDash !== patch.dashUrl) {
    invalidatePreparedMedia(item);
  }
  try {
    chrome.runtime.sendMessage({ action: 'updateItemMetadata', id: item.id, ...patch });
  } catch {}
  return patch;
}

function throttledProgress() {
  let last = 0;
  let lastMsg = '';
  return (msg) => {
    if (!msg) return;
    const now = Date.now();
    if (msg === lastMsg && now - last < 600) return;
    if (now - last < 220) return;
    last = now;
    lastMsg = msg;
    showToast(msg);
  };
}

async function prepareItemMedia(item, opts = {}) {
  if (!item || !isVideoItem(item)) throw new Error('Not a video item');
  // Explicitly refuse to save a known split DASH video-only track before audio was captured.
  if (item.audioPending && item.streamType !== 'dash' && item.streamType !== 'hls' && !item.dashUrl && !item.audioUrl) {
    throw new Error('Audio track has not been captured yet — play the video a few seconds and collect again (refusing to save video-only output)');
  }
  if (item.isDash && !item.audioUrl && item.streamType !== 'dash' && item.streamType !== 'hls' && !item.dashUrl && item.hasAudio !== false) {
    throw new Error('Audio track is missing for this DASH video — refusing to save video-only output; play a few seconds and re-collect');
  }

  const isExpired = Boolean(item.expiresAt && Date.now() > item.expiresAt);
  if (isExpired && item.sourceTabId == null) {
    throw new Error('Signed URL expired and no source tab is available to re-resolve — reopen the video page and re-collect');
  }
  const shouldRefresh = item.sourceTabId != null && (
    item.platform === 'tiktok' ||
    item.platform === 'linkedin' ||
    item.requiresPageContext ||
    isExpired ||
    (item.expiresAt && Date.now() > item.expiresAt - 120000)
  );

  const attempt = async (forceRefresh) => {
    if (forceRefresh) {
      const fresh = await requestFreshItem(item);
      if (fresh && fresh.conflict) {
        console.warn('[Media Collector] Re-resolution identity conflict:', fresh.reason || 'pinned identity not matched');
        if (isExpired) throw new Error('Refreshed media identity conflicts with the collected video — refusing to switch candidates');
      } else if (fresh && fresh.item && fresh.item.url) {
        applyFreshItem(item, fresh.item, fresh.identitySource);
      } else if (isExpired) {
        throw new Error('Signed URL expired and re-resolution failed — reopen the video page and re-collect');
      }
    }
    const deps = {
      fetchResource: (url, it, fopts) => fetchMediaResource(url, it || item, fopts),
      onProgress: (msg, meta) => {
        if (opts.onProgress) opts.onProgress(msg, meta);
      }
    };
    return await Pipeline.prepareMedia(item, deps);
  };

  let refreshedOnce = false;
  if (shouldRefresh) {
    const fresh = await requestFreshItem(item);
    if (fresh && fresh.conflict) {
      console.warn('[Media Collector] Re-resolution identity conflict:', fresh.reason || 'pinned identity not matched');
      if (isExpired) throw new Error('Refreshed media identity conflicts with the collected video — refusing to switch candidates');
    } else if (fresh && fresh.item && fresh.item.url) {
      applyFreshItem(item, fresh.item, fresh.identitySource);
      refreshedOnce = true;
    } else if (isExpired) {
      throw new Error('Signed URL expired and re-resolution failed — reopen the video page and re-collect');
    }
  }

  try {
    return await attempt(false);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    const challengeLike = err && (err.code === 'HTML_RESPONSE' || err.code === 'CHALLENGE' || err.code === 'HTTP_STATUS' || /HTML|challenge|HTTP 403/i.test(msg));
    if (challengeLike && item.sourceTabId != null && !refreshedOnce) {
      // TikTok/session-bound CDN URL expired between collect and download: re-resolve once and retry.
      const fresh = await requestFreshItem(item);
      if (fresh && fresh.conflict) {
        console.warn('[Media Collector] Re-resolution identity conflict:', fresh.reason || 'pinned identity not matched');
      } else if (fresh && fresh.item && fresh.item.url) {
        applyFreshItem(item, fresh.item, fresh.identitySource);
        try {
          return await attempt(false);
        } catch (err2) {
          if (item.platform === 'tiktok') {
            throw new Error('TikTok session expired, reopen video and retry');
          }
          throw err2;
        }
      }
    }
    if (item.platform === 'tiktok' && challengeLike) {
      throw new Error('TikTok session expired, reopen video and retry');
    }
    throw err;
  }
}

async function getPreparedMedia(item, opts = {}) {
  const key = preparedCacheKey(item);
  let entry = preparedMediaCache.get(key);
  if (!entry) {
    const progress = throttledProgress();
    const promise = prepareItemMedia(item, {
      onProgress: (msg, meta) => {
        progress(msg);
        if (opts.onProgress) opts.onProgress(msg, meta);
      }
    }).then((result) => {
      if (result && typeof result.hasAudio === 'boolean' && item.hasAudio !== result.hasAudio) {
        item.hasAudio = result.hasAudio;
        if (item.hasAudio) { item.audioPending = false; item.silent = false; }
        try { chrome.runtime.sendMessage({ action: 'updateItemMetadata', id: item.id, hasAudio: item.hasAudio, audioPending: item.audioPending }); } catch {}
      }
      return result;
    }).catch((err) => {
      preparedMediaCache.delete(key);
      throw err;
    });
    entry = { promise };
    preparedMediaCache.set(key, entry);
  }
  return await entry.promise;
}

function showToast(msg) {
  const toast = document.getElementById('toast');
  document.getElementById('toastMsg').textContent = msg;
  toast.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => toast.classList.remove('show'), 3600);
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// ---- Quality Buckets & Lazy Size ----
function parseVariantWidth(variant) {
  if (variant.label) {
    const m = String(variant.label).match(/(\d+)\s*w/i);
    if (m) return parseInt(m[1], 10);
  }
  try {
    const u = new URL(variant.url);
    for (const p of ['w', 'width', 'maxwidth']) {
      const val = u.searchParams.get(p);
      if (val && /^\d+$/.test(val)) return parseInt(val, 10);
    }
  } catch {}
  return null;
}

function getBucketedVariants(rawVariants) {
  if (!Array.isArray(rawVariants) || rawVariants.length <= 1) return [];

  const enriched = rawVariants.map((v) => ({
    url: v.url,
    label: v.label || 'Source',
    width: parseVariantWidth(v)
  }));

  const usedUrls = new Set();
  const buckets = [];

  // 1. Original (explicit label "Original" or first variant if none)
  const original = enriched.find((v) => v.label.toLowerCase() === 'original');
  if (original) {
    usedUrls.add(original.url);
    buckets.push({ name: 'Original', width: original.width, url: original.url });
  }

  // 2. Width buckets: Large (~1920), Medium (~1280), Small (~800), Thumbnail (~400)
  const targets = [
    { name: 'Large', target: 1920 },
    { name: 'Medium', target: 1280 },
    { name: 'Small', target: 800 },
    { name: 'Thumbnail', target: 400 }
  ];

  const withWidth = enriched.filter((v) => !usedUrls.has(v.url) && v.width);

  targets.forEach(({ name, target }) => {
    let best = null;
    let bestDiff = Infinity;
    for (const v of withWidth) {
      if (usedUrls.has(v.url)) continue;
      const diff = Math.abs(v.width - target);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = v;
      }
    }
    if (best && bestDiff <= target * 0.65) {
      usedUrls.add(best.url);
      buckets.push({ name, width: best.width, url: best.url });
    }
  });

  // Sort non-Original buckets descending by width
  const origPart = buckets.filter((b) => b.name === 'Original');
  const restPart = buckets.filter((b) => b.name !== 'Original').sort((a, b) => (b.width || 0) - (a.width || 0));
  const result = [...origPart, ...restPart].slice(0, 5);

  // Fallback if no width buckets matched
  if (result.length < 2) {
    const names = ['Original', 'Large', 'Medium', 'Small', 'Thumbnail'];
    const fallback = [];
    const seen = new Set();
    for (const v of enriched) {
      if (seen.has(v.url)) continue;
      seen.add(v.url);
      fallback.push({
        name: names[fallback.length] || 'Source',
        width: v.width,
        url: v.url
      });
      if (fallback.length >= 5) break;
    }
    return fallback;
  }

  return result;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(0.1, bytes / 1024).toFixed(1)} KB`;
}

function formatOptionLabel(bucket) {
  const parts = [bucket.name];
  if (bucket.width) parts.push(`${bucket.width}px`);
  const size = variantSizeCache.get(bucket.url);
  if (size) parts.push(size);
  return parts.join(' · ');
}

function formatTriggerLabel(bucket) {
  const size = variantSizeCache.get(bucket.url);
  return size ? `${bucket.name} · ${size}` : bucket.name;
}

async function fetchVariantSize(url) {
  if (variantSizeCache.has(url)) return variantSizeCache.get(url);
  try {
    const res = await fetch(url, { method: 'HEAD' });
    if (!res.ok) {
      variantSizeCache.set(url, null);
      return null;
    }
    const len = parseInt(res.headers.get('content-length') || '', 10);
    const formatted = formatBytes(len);
    variantSizeCache.set(url, formatted);
    return formatted;
  } catch {
    variantSizeCache.set(url, null);
    return null;
  }
}

function positionQualityMenu(dropdownEl, triggerEl, menuEl) {
  if (!dropdownEl || !triggerEl || !menuEl) return;
  const margin = 8;
  const gap = 6;
  const viewportW = Math.max(0, window.innerWidth);
  const viewportH = Math.max(0, window.innerHeight);
  const triggerRect = triggerEl.getBoundingClientRect();
  const maxWidth = Math.max(140, viewportW - margin * 2);
  const desiredWidth = Math.min(240, maxWidth);
  menuEl.style.width = desiredWidth + 'px';
  menuEl.style.maxHeight = 'none';
  const naturalHeight = Math.max(1, menuEl.scrollHeight || menuEl.offsetHeight || 1);
  const belowSpace = Math.max(0, viewportH - triggerRect.bottom - gap - margin);
  const aboveSpace = Math.max(0, triggerRect.top - gap - margin);
  const openUp = naturalHeight > belowSpace && aboveSpace > belowSpace;
  const available = Math.max(64, openUp ? aboveSpace : belowSpace);
  const visibleHeight = Math.min(naturalHeight, available);
  menuEl.style.maxHeight = Math.floor(available) + 'px';
  const menuWidth = menuEl.offsetWidth || desiredWidth;
  let left = triggerRect.left;
  if (left + menuWidth > viewportW - margin) left = triggerRect.right - menuWidth;
  left = Math.max(margin, Math.min(left, Math.max(margin, viewportW - menuWidth - margin)));
  let top = openUp
    ? triggerRect.top - gap - visibleHeight
    : triggerRect.bottom + gap;
  if (top + visibleHeight > viewportH - margin) top = viewportH - margin - visibleHeight;
  if (top < margin) top = margin;
  menuEl.style.left = Math.round(left) + 'px';
  menuEl.style.top = Math.round(top) + 'px';
  menuEl.classList.toggle('open-up', openUp);
  menuEl.classList.toggle('is-scrollable', naturalHeight > available + 1);
}

function closeAllDropdowns() {
  document.querySelectorAll('.quality-dropdown.open').forEach((el) => {
    el.classList.remove('open');
    el.closest('.image-card')?.classList.remove('dropdown-open');
  });
}

function repositionOpenQualityMenus() {
  document.querySelectorAll('.quality-dropdown.open').forEach((dropdownEl) => {
    positionQualityMenu(
      dropdownEl,
      dropdownEl.querySelector('.quality-trigger'),
      dropdownEl.querySelector('.quality-menu')
    );
  });
}

function getItemTitleText(img) {
  const raw = img && (img.title || img.caption || img.alt);
  return String(raw || '').replace(/\s+/g, ' ').trim();
}

function getItemSourceLabel(img) {
  const raw = img && img.source;
  if (raw) return String(raw).replace(/^www\./i, '');
  try {
    if (img && img.pageUrl) return new URL(img.pageUrl).hostname.replace(/^www\./i, '');
  } catch {}
  return 'unknown source';
}

function renderItemMetaHtml(img, isVideo, durText) {
  const tags = [];
  const typeLabel = isVideo ? 'Video' : 'Image';
  tags.push(`<span class="card-meta-tag">${typeLabel}</span>`);
  if (Number.isFinite(img.width) && Number.isFinite(img.height) && img.width > 0 && img.height > 0) {
    tags.push(`<span class="card-meta-tag">${img.width}×${img.height}</span>`);
  } else if (Number.isFinite(img.width) && img.width > 0) {
    tags.push(`<span class="card-meta-tag">${img.width}px</span>`);
  }
  if (isVideo && durText) tags.push(`<span class="card-meta-tag">${escapeHtml(durText)}</span>`);
  if (Number.isFinite(img.slideCount) && img.slideCount > 1) {
    const idx = Number.isFinite(img.slideIndex) ? img.slideIndex + 1 : 1;
    tags.push(`<span class="card-meta-tag">Slide ${idx}/${img.slideCount}</span>`);
  }
  if (img.postId) tags.push(`<span class="card-meta-tag" title="${escapeHtml(img.postId)}">#${escapeHtml(String(img.postId).slice(0, 12))}</span>`);
  return tags.join('');
}

// ---- Load ----
function loadImages() {
  chrome.runtime.sendMessage({ action: 'getImages' }, (res) => {
    if (res && res.images) {
      images = res.images;
      const validIds = new Set(images.map(i => i.id));
      for (const id of [...selectedIds]) {
        if (!validIds.has(id)) selectedIds.delete(id);
      }
      render();
      processPendingDownloads();
      if (lightboxEl.classList.contains('open') && images[lightboxIndex]) {
        syncLightboxDownloadButton(images[lightboxIndex]);
      }
    }
  });
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// ---- Render ----
function render() {
  const container = document.getElementById('galleryContainer');
  const metaBar   = document.getElementById('metaBar');

  if (images.length === 0) {
    container.innerHTML = `
      <div class="empty-viewport">
        <div class="empty-glyph">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
            <circle cx="8.5" cy="8.5" r="1.5"/>
            <polyline points="21 15 16 10 5 21"/>
          </svg>
        </div>
        <div class="empty-title">مساحة العمل فارغة</div>
        <div class="empty-sub">اسحب أي صورة لتسجيلها هنا</div>
      </div>`;
    metaBar.innerHTML = '';
    updateSelUI();
    return;
  }

  const counts = DS ? DS.getDownloadStateCounts(images) : {
    total: images.length,
    collected: images.filter(i => getItemDownloadState(i) === 'collected').length,
    downloading: images.filter(i => getItemDownloadState(i) === 'downloading').length,
    downloaded: images.filter(i => getItemDownloadState(i) === 'downloaded').length,
    failed: images.filter(i => getItemDownloadState(i) === 'failed').length
  };
  metaBar.innerHTML = `
    <span class="meta-counter">TOTAL: ${images.length} ASSETS · COLLECTED ${counts.collected} · DOWNLOADING ${counts.downloading} · DOWNLOADED ${counts.downloaded} · FAILED ${counts.failed}</span>
    <span>يتم التصدير كملف ZIP واحد منظم حسب المصدر</span>
  `;

  const grid = document.createElement('div');
  grid.className = 'gallery-grid';

  images.forEach((img, index) => {
    const isSel = selectedIds.has(img.id);
    const isVideo = isVideoItem(img);
    const buckets = getBucketedVariants(img.variants);
    const hasVariants = buckets.length > 1;
    const durText = isVideo ? formatDuration(img.duration) : '';
    const isExpired = isVideo && Boolean(img.expiresAt && Date.now() > img.expiresAt);
    const srcLabel = isVideo && img.sourcePath ? `${img.sourcePath} · ` : '';
    const dlMeta = getDownloadStateMeta(img);
    const canDownloadNow = dlMeta.state === 'collected' || dlMeta.state === 'failed';
    const downloadIcon = dlMeta.state === 'downloading'
      ? ICONS.spinner
      : (dlMeta.state === 'downloaded' ? ICONS.check : (dlMeta.state === 'failed' ? ICONS.retry : ICONS.download));
    const downloadTitle = dlMeta.state === 'downloading'
      ? dlMeta.title
      : (dlMeta.state === 'downloaded' ? dlMeta.title : (dlMeta.state === 'failed' ? 'إعادة محاولة التحميل' : 'تحميل مباشر'));
    const chipTitle = dlMeta.state === 'downloaded' && img.downloadRelativePath
      ? `${dlMeta.title} — ${img.downloadRelativePath}`
      : dlMeta.title;
    let trackBadgeText = '';
    let trackBadgeClass = 'video-meta-badge';
    if (isVideo) {
      if (isExpired) {
        trackBadgeText = 'expired';
        trackBadgeClass = 'video-meta-badge warn';
      } else if (img.audioPending && img.hasAudio !== false) {
        trackBadgeText = 'waiting for audio';
        trackBadgeClass = 'video-meta-badge info';
      } else if (img.hasAudio === false) {
        trackBadgeText = 'no audio';
        trackBadgeClass = 'video-meta-badge silent';
      } else {
        trackBadgeText = 'video+audio';
        trackBadgeClass = 'video-meta-badge';
      }
    }
    const metaTitle = isVideo
      ? `platform: ${img.platform || img.source || 'unknown'} | source: ${img.sourcePath || 'unknown'} | identity: ${img.identitySource || 'unknown'} | id: ${img.identityId || img.assetId || 'n/a'}`
      : '';
    const card  = document.createElement('div');
    card.className = 'image-card' + (isSel ? ' selected' : '');
    card.dataset.itemId = img.id;
    card.dataset.downloadState = dlMeta.state;

    const posterSrc = img.poster || videoThumbCache.get(img.id) || '';
    const viewportHtml = isVideo
      ? `${posterSrc
            ? `<img src="${escapeHtml(posterSrc)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.opacity='0.15'">`
            : `<div class="video-poster-fallback">${ICONS.video}</div>`}
         <div class="video-play-badge">${ICONS.play}</div>
         ${durText ? `<span class="video-duration-badge">${escapeHtml(durText)}</span>` : ''}
         <span class="${trackBadgeClass}" title="${escapeHtml(metaTitle)}">${escapeHtml(srcLabel)}${img.quality ? escapeHtml(img.quality) + ' · ' : ''}${escapeHtml(trackBadgeText)}</span>`
      : `<img src="${escapeHtml(img.url)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.opacity='0.15'">`;

    const titleText = getItemTitleText(img) || (isVideo ? 'Untitled video' : 'Untitled image');
    const sourceLabel = getItemSourceLabel(img);
    const platformLabel = String(img.platform || '').trim();
    const qualityLabel = String(img.quality || '').trim();
    const qualityTagHtml = qualityLabel
      ? `<span class="card-meta-tag quality-info" title="Quality: ${escapeHtml(qualityLabel)}">${escapeHtml(qualityLabel)}</span>`
      : '';
    const metaHtml = renderItemMetaHtml(img, isVideo, durText);

    card.innerHTML = `
      <div class="card-preview">
        <div class="card-viewport">
          ${viewportHtml}
        </div>
        <div class="card-preview-toolbar">
          <div class="card-preview-actions">
            <button type="button" class="action-btn-circle action-checkbox ${isSel ? 'checked' : ''}" title="${isSel ? 'إلغاء التحديد' : 'تحديد'}" aria-label="${isSel ? 'إلغاء التحديد' : 'تحديد'}" aria-pressed="${isSel ? 'true' : 'false'}">${isSel ? ICONS.check : ''}</button>
            <button type="button" class="action-btn-circle btn-preview" title="معاينة" aria-label="معاينة">${ICONS.preview}</button>
          </div>
          <button type="button" class="action-btn-circle btn-trash" data-id="${escapeHtml(img.id)}" title="حذف" aria-label="حذف">${ICONS.close}</button>
        </div>
      </div>
      <div class="card-info">
        <div class="card-source-row">
          <span class="card-source card-source-domain" title="${escapeHtml(sourceLabel)}">${escapeHtml(sourceLabel)}</span>
          ${platformLabel ? `<span class="card-platform" title="${escapeHtml(platformLabel)}">${escapeHtml(platformLabel)}</span>` : ''}
        </div>
        <div class="card-title" title="${escapeHtml(titleText)}">${escapeHtml(titleText)}</div>
        <div class="card-meta">${metaHtml}${qualityTagHtml}</div>
        <div class="card-controls-row">
          <span class="download-state-chip state-${dlMeta.state}" title="${escapeHtml(chipTitle)}" aria-label="Download status: ${dlMeta.label}">${ICONS[dlMeta.icon]}<span>${dlMeta.label}</span></span>
          <div class="card-controls-actions">
            ${hasVariants ? `
              <div class="quality-dropdown">
                <button type="button" class="quality-trigger" title="اختيار الجودة">
                  <span class="quality-trigger-label"></span>
                  ${ICONS.chevron}
                </button>
                <div class="quality-menu"></div>
              </div>
            ` : ''}
            <button type="button" class="btn-download-icon state-${dlMeta.state}" title="${escapeHtml(downloadTitle)}" aria-label="${escapeHtml(downloadTitle)}" ${canDownloadNow ? '' : 'disabled'}>${downloadIcon}</button>
          </div>
        </div>
      </div>
    `;

    const cardImg = card.querySelector('.card-viewport img');

    // Lazily generate & cache frame thumbnail for simple progressive videos without a poster
    if (isVideo && !posterSrc && !isHlsItem(img) && !needsPipelinePreview(img) && !isExpired) {
      generateVideoThumbnail(img, card.querySelector('.card-viewport'));
    }

    if (hasVariants) {
      const dropdownEl   = card.querySelector('.quality-dropdown');
      const triggerEl    = card.querySelector('.quality-trigger');
      const triggerLabel = card.querySelector('.quality-trigger-label');
      const menuEl       = card.querySelector('.quality-menu');

      const getCurrentBucket = () => buckets.find((b) => b.url === img.url) || buckets[0];

      const renderMenuOptions = () => {
        const current = getCurrentBucket();
        const triggerText = formatTriggerLabel(current);
        triggerLabel.textContent = triggerText;
        triggerEl.title = 'اختيار الجودة — ' + triggerText;
        const qualityInfoEl = card.querySelector('.quality-info');
        if (qualityInfoEl) {
          const q = String(img.quality || '').trim();
          if (q) {
            qualityInfoEl.textContent = q;
            qualityInfoEl.title = 'Quality: ' + q;
          }
        }
        menuEl.innerHTML = '';

        buckets.forEach((bucket) => {
          const isCurrent = bucket.url === current.url;
          const opt = document.createElement('button');
          opt.type = 'button';
          opt.className = 'quality-option' + (isCurrent ? ' selected' : '');
          opt.innerHTML = `
            <span class="quality-option-text">${escapeHtml(formatOptionLabel(bucket))}</span>
            <span class="quality-option-check">${isCurrent ? ICONS.check : ''}</span>
          `;

          opt.addEventListener('click', (e) => {
            e.stopPropagation();
            const newUrl = bucket.url;
            const prevUrl = img.url;
            closeAllDropdowns();
            if (newUrl === prevUrl) return;

            const prevSnapshot = {
              url: img.url,
              videoUrl: img.videoUrl,
              audioUrl: img.audioUrl,
              streamType: img.streamType,
              isDash: img.isDash,
              hasAudio: img.hasAudio,
              audioPending: img.audioPending,
              quality: img.quality,
              dashUrl: img.dashUrl,
              requiresPageContext: img.requiresPageContext
            };

            const variantMeta = (img.variants || []).find((v) => v && v.url === newUrl) || {};
            const qualityPatch = {
              url: newUrl,
              videoUrl: newUrl,
              audioUrl: variantMeta.audioUrl != null ? (variantMeta.audioUrl || null) : (variantMeta.streamType === 'progressive' ? null : (img.audioUrl || null)),
              streamType: variantMeta.streamType || img.streamType || 'progressive',
              isDash: variantMeta.isDash != null ? Boolean(variantMeta.isDash) : false,
              hasAudio: variantMeta.hasAudio != null ? Boolean(variantMeta.hasAudio) : true,
              audioPending: false,
              quality: variantMeta.quality || variantMeta.label || bucket.label || null,
              dashUrl: variantMeta.dashUrl || null,
              requiresPageContext: Boolean(variantMeta.requiresPageContext || (variantMeta.streamType === 'hls' && img.platform === 'linkedin'))
            };

            img.url = qualityPatch.url;
            img.videoUrl = qualityPatch.videoUrl;
            img.audioUrl = qualityPatch.audioUrl;
            img.streamType = qualityPatch.streamType;
            img.isDash = qualityPatch.isDash;
            img.hasAudio = qualityPatch.hasAudio;
            img.audioPending = qualityPatch.audioPending;
            img.quality = qualityPatch.quality;
            img.dashUrl = qualityPatch.dashUrl;
            img.requiresPageContext = qualityPatch.requiresPageContext;
            invalidatePreparedMedia(img);
            if (!isVideo && cardImg) {
              cardImg.style.opacity = '1';
              cardImg.src = newUrl;
            }
            renderMenuOptions();

            if (lightboxIndex === index) {
              updateLightboxContent();
            }

            chrome.runtime.sendMessage(
              { action: 'updateImageQuality', id: img.id, ...qualityPatch },
              (res) => {
                if (chrome.runtime.lastError || !res || !res.success) {
                  Object.assign(img, prevSnapshot);
                  invalidatePreparedMedia(img);
                  if (!isVideo && cardImg) cardImg.src = prevUrl;
                  renderMenuOptions();
                  if (lightboxIndex === index) updateLightboxContent();
                  showToast('تعذّر حفظ الجودة المختارة');
                }
              }
            );
          });

          menuEl.appendChild(opt);
        });
      };

      renderMenuOptions();

      let sizesRequested = false;
      triggerEl.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = !dropdownEl.classList.contains('open');
        closeAllDropdowns();
        if (!willOpen) return;

        dropdownEl.classList.add('open');
        card.classList.add('dropdown-open');
        positionQualityMenu(dropdownEl, triggerEl, menuEl);

        if (!sizesRequested) {
          sizesRequested = true;
          buckets.forEach((bucket) => {
            fetchVariantSize(bucket.url).then(() => {
              renderMenuOptions();
              if (dropdownEl.classList.contains('open')) {
                positionQualityMenu(dropdownEl, triggerEl, menuEl);
              }
            });
          });
        }
      });
    }

    card.querySelector('.btn-trash').addEventListener('click', (e) => {
      e.stopPropagation();
      deleteImage(img.id);
    });

    card.querySelector('.action-checkbox').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleSelect(img.id);
    });

    card.querySelector('.btn-preview').addEventListener('click', (e) => {
      e.stopPropagation();
      openLightbox(index);
    });

    card.querySelector('.card-viewport').addEventListener('click', () => openLightbox(index));

    card.querySelector('.btn-download-icon').addEventListener('click', (e) => {
      e.stopPropagation();
      downloadSingleImage(img);
    });

    grid.appendChild(card);
  });

  container.innerHTML = '';
  container.appendChild(grid);
  updateSelUI();
}

// ---- Select ----
function toggleSelect(id) {
  selectedIds.has(id) ? selectedIds.delete(id) : selectedIds.add(id);
  render();
}

function updateSelUI() {
  const btnSel  = document.getElementById('btnSel');
  const txtEl   = document.getElementById('btnToggleAllText');
  document.getElementById('selCount').textContent = selectedIds.size;
  btnSel.style.display = selectedIds.size > 0 ? 'inline-flex' : 'none';
  txtEl.textContent = (images.length > 0 && selectedIds.size === images.length)
    ? 'إلغاء التحديد'
    : 'تحديد الكل';
}

// ---- Delete ----
function deleteImage(id) {
  chrome.runtime.sendMessage({ action: 'deleteImage', id: id }, () => {
    images = images.filter(img => img.id !== id);
    selectedIds.delete(id);
    render();
  });
}

// ---- Helpers ----
function getExtension(url, isVideo = false) {
  if (url.startsWith('data:image/png'))  return 'png';
  if (url.startsWith('data:image/webp')) return 'webp';
  if (url.startsWith('data:image/gif'))  return 'gif';
  try {
    const m = url.split('?')[0].split('#')[0].match(/\.(jpg|jpeg|png|webp|gif|svg|avif|mp4|webm|mov)$/i);
    if (m) return m[1].toLowerCase();
  } catch (e) {}
  return isVideo ? 'mp4' : 'jpg';
}

function cleanDomain(source) {
  return (source || 'source')
    .replace(/^www\./i, '')
    .replace(/[\\/:*?"<>|.]/g, '_')
    .trim();
}

// ---- Fetch image as Blob ----
async function fetchBlob(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('fetch failed');
    return await r.blob();
  } catch {
    return null;
  }
}

// ---- ZIP Export ----
async function fetchLatestImages() {
  const res = await sendBackgroundMessage({ action: 'getImages' });
  if (res && Array.isArray(res.images)) return res.images;
  return images;
}

function getBatchName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `MediaCollector_${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
}

async function buildAndDownloadZip(targetImages, opts = {}) {
  if (!window.JSZip) {
    showToast('JSZip غير موجودة، تأكد من تحميل jszip.min.js');
    return;
  }
  if (zipInProgress) {
    showToast('عملية تصدير ZIP قيد التنفيذ بالفعل');
    return;
  }

  zipInProgress = true;
  try {
    // Always select from the latest persisted state so items completed in
    // another surface are excluded and active downloads are not duplicated.
    const fresh = await fetchLatestImages();
    images = fresh;
    const validIds = new Set(fresh.map((i) => i.id));
    for (const id of [...selectedIds]) {
      if (!validIds.has(id)) selectedIds.delete(id);
    }
    render();

    let candidates;
    if (Array.isArray(targetImages)) {
      const requestedIds = new Set(targetImages.map((i) => i && i.id).filter(Boolean));
      candidates = fresh.filter((i) => requestedIds.has(i.id));
    } else if (opts.mode === 'selected') {
      candidates = fresh.filter((i) => selectedIds.has(i.id));
    } else {
      candidates = fresh;
    }

    const plan = DS
      ? DS.planZipSelection(candidates)
      : { eligible: candidates.filter((i) => {
          const s = getItemDownloadState(i);
          return s === 'collected' || s === 'failed';
        }), excluded: [] };
    const eligible = plan.eligible;

    if (eligible.length === 0) {
      if (plan.excluded && plan.excluded.some((e) => e.reason === 'downloading')) {
        showToast('العناصر الجاري تحميلها غير مشمولة في ZIP — انتظر اكتمالها أو إلغاءها');
      } else {
        showToast('لا توجد عناصر جديدة للتصدير (العناصر المحمّلة مستبعدة)');
      }
      return;
    }

    // Single eligible item keeps the existing direct-download behavior.
    if (eligible.length === 1) {
      await downloadSingleImage(eligible[0]);
      return;
    }

    showToast(`جاري تجميع ${eligible.length} عنصر داخل ZIP...`);

    const zip      = new JSZip();
    const folder   = zip.folder(getBatchName());
    const counters = {};
    let completed  = 0;
    const failures = [];
    const included = [];

    const fetches = eligible.map(async (img) => {
      const domain  = cleanDomain(img.source);
      if (!counters[domain]) counters[domain] = 0;
      counters[domain]++;
      const idx  = String(counters[domain]).padStart(2, '0');

      let blob = null;
      let ext = getExtension(img.url, isVideoItem(img));
      try {
        if (isVideoItem(img)) {
          const prepared = await getPreparedMedia(img, { onProgress: () => {} });
          if (!prepared || !prepared.blob || prepared.blob.size === 0) throw new Error('Prepared media is empty');
          blob = prepared.blob;
          ext = prepared.ext || 'mp4';
        } else {
          blob = await fetchBlob(img.url);
          if (!blob || blob.size === 0) throw new Error('image fetch failed');
        }
        const name = `${domain}_${idx}_MediaCollector.${ext}`;
        folder.file(name, blob);
        included.push(img);
      } catch (err) {
        console.error('[Media Collector] ZIP item failed:', img.platform, img.id, err);
        failures.push({ id: img.id, platform: img.platform, error: err && err.message ? err.message : String(err) });
      }
      completed++;
      showToast(`جاري تحميل الملفات... ${completed}/${eligible.length}`);
    });

    await Promise.all(fetches);

    if (included.length === 0) {
      // Generation failed for all items: leave gallery states untouched.
      console.error('[Media Collector] ZIP export failed for all items', failures);
      showToast(`فشل تصدير كل العناصر: ${(failures[0] && failures[0].error) || 'unknown error'}`);
      return;
    }

    let zipBlob;
    try {
      zipBlob = await zip.generateAsync({
        type: 'blob',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 }
      }, (meta) => {
        if (meta.percent < 100) {
          showToast(`ضغط الملفات... ${Math.round(meta.percent)}%`);
        }
      });
    } catch (err) {
      console.error('[Media Collector] ZIP generation failed:', err);
      showToast('فشل إنشاء ملف ZIP — لم تتغير حالات العناصر');
      return;
    }

    const target = DP
      ? DP.buildDownloadTarget(null, { category: 'archive', now: Date.now() })
      : { filename: `${getBatchName()}.zip`, relativePath: `Media Collector/Archives/${getBatchName()}.zip`, conflictAction: 'uniquify' };

    const includedIds = included.map((i) => i.id);
    const failedIds = failures.map((f) => f.id).filter((id) => !includedIds.includes(id));

    const downloadId = await downloadBlobWithTarget(zipBlob, target, {
      downloadType: 'zip_archive',
      itemIds: includedIds,
      platform: 'multiple'
    });
    if (!downloadId) {
      // Browser failed to start the ZIP download: leave gallery states untouched.
      showToast('تعذّر بدء تحميل ملف ZIP');
      return;
    }

    await sendBackgroundMessage({
      action: 'registerZipDownload',
      downloadId,
      itemIds: includedIds,
      failedItemIds: failedIds,
      filename: target.filename,
      relativePath: target.relativePath,
      failedError: (failures[0] && failures[0].error) || 'zip_item_preparation_failed'
    });

    if (failures.length > 0) {
      console.error('[Media Collector] ZIP export had failures', failures);
      showToast(`تم بدء تصدير ${included.length} من ${eligible.length} — فشل ${failures.length}: ${failures[0].error || 'unknown error'}`);
    } else {
      showToast(`تم بدء تصدير ${included.length} عنصر بنجاح إلى Archives`);
    }
    loadImages();
  } finally {
    zipInProgress = false;
  }
}

const videoThumbCache = new Map();
const videoThumbPending = new Set();

function generateVideoThumbnail(item, viewportEl) {
  if (!item || !item.url || videoThumbPending.has(item.id)) return;
  videoThumbPending.add(item.id);

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.crossOrigin = 'anonymous';
  video.src = stripChunkParams(item.url);

  const cleanup = () => {
    video.pause();
    video.removeAttribute('src');
    video.load();
    videoThumbPending.delete(item.id);
  };

  const timer = setTimeout(cleanup, 6000);

  video.addEventListener('loadeddata', () => {
    try {
      const targetTime = Math.min(0.5, (video.duration || 1) * 0.1);
      if (targetTime > 0) video.currentTime = targetTime;
      else capture();
    } catch {
      cleanup();
      clearTimeout(timer);
    }
  });

  const capture = () => {
    try {
      if (!video.videoWidth || !video.videoHeight) throw new Error('no frame');
      const maxW = 420;
      const scale = Math.min(1, maxW / video.videoWidth);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
      videoThumbCache.set(item.id, dataUrl);
      item.poster = dataUrl;
      chrome.runtime.sendMessage({ action: 'updateImagePoster', id: item.id, poster: dataUrl });
      const fallback = viewportEl?.querySelector('.video-poster-fallback');
      if (fallback) {
        const thumbImg = document.createElement('img');
        thumbImg.src = dataUrl;
        thumbImg.referrerPolicy = 'no-referrer';
        fallback.replaceWith(thumbImg);
      }
    } catch {
      // Keep fallback icon + duration badge
    } finally {
      clearTimeout(timer);
      cleanup();
    }
  };

  video.addEventListener('seeked', capture);
  video.addEventListener('error', () => {
    clearTimeout(timer);
    cleanup();
  });
}

function stripChunkParams(rawUrl) {
  try {
    const u = new URL(rawUrl);
    ['bytestart', 'byteend', 'range'].forEach((p) => u.searchParams.delete(p));
    return u.toString();
  } catch {
    return rawUrl;
  }
}

const DOWNLOAD_URL_REVOKE_MS = 120000;

async function dispatchChromeDownload(url, target, meta = {}) {
  if (!DownloadService) return null;
  let result;
  if (typeof DownloadService.startDownloadDetailed === 'function') {
    result = await DownloadService.startDownloadDetailed(chrome, url, target, meta);
  } else {
    const id = await DownloadService.startDownload(chrome, url, target, meta);
    result = { id: id || null, diagnostic: null };
  }
  if (result && result.diagnostic) {
    await sendBackgroundMessage({ action: 'recordDownloadDiagnostic', diagnostic: result.diagnostic });
  }
  return (result && result.id) || null;
}

function downloadBlobWithTarget(blob, target, meta = {}) {
  return new Promise((resolve) => {
    const blobUrl = URL.createObjectURL(blob);
    dispatchChromeDownload(blobUrl, target, meta).then((id) => {
      setTimeout(() => URL.revokeObjectURL(blobUrl), DOWNLOAD_URL_REVOKE_MS);
      resolve(id || null);
    });
  });
}

function downloadUrlWithTarget(url, target, meta = {}) {
  return dispatchChromeDownload(url, target, meta).then((id) => id || null);
}

async function markItemDownloadFailed(item, error) {
  const msg = String(error || 'download_failed');
  const res = await sendBackgroundMessage({ action: 'markDownloadFailed', itemId: item.id, error: msg });
  if (res && res.downloadState) {
    item.downloadState = res.downloadState;
  } else {
    item.downloadState = 'failed';
  }
  item.downloadError = msg;
  item.downloadPendingStart = false;
}

async function registerItemDownload(item, downloadId, opts = {}) {
  const res = await sendBackgroundMessage({
    action: 'registerDownload',
    itemId: item.id,
    downloadId,
    kind: opts.kind || 'single',
    filename: (opts.target && opts.target.filename) || null,
    relativePath: (opts.target && opts.target.relativePath) || null
  });
  if (res && res.success) {
    item.downloadId = Number(downloadId);
    item.downloadPendingStart = false;
    if (opts.target) {
      item.downloadFilename = opts.target.filename;
      item.downloadRelativePath = opts.target.relativePath;
    }
  }
  return Boolean(res && res.success);
}

async function downloadSeparateFallback(item, tracks) {
  // Explicit mux-failure fallback ONLY: both tracks were already validated as real media.
  console.error('[Media Collector] MUX FAILED — explicit two-file fallback (video + audio):', {
    id: item.id,
    platform: item.platform,
    videoUrl: DownloadService ? DownloadService.redactUrlForDiagnostics(item.url) : '[redacted]',
    audioUrl: DownloadService ? DownloadService.redactUrlForDiagnostics(item.audioUrl) : '[redacted]'
  });
  const ts = Date.now();
  const videoTarget = DP
    ? DP.buildDownloadTarget(item, { kind: 'video', ext: 'mp4', now: ts })
    : { filename: `video_${ts}.mp4`, relativePath: `Media Collector/Videos/video_${ts}.mp4`, conflictAction: 'uniquify' };
  const audioTarget = DP
    ? DP.buildDownloadTarget(item, { kind: 'video', ext: 'm4a', now: ts })
    : { filename: `audio_${ts}.m4a`, relativePath: `Media Collector/Videos/audio_${ts}.m4a`, conflictAction: 'uniquify' };
  const videoBlob = new Blob([tracks.videoBytes], { type: 'video/mp4' });
  const audioBlob = new Blob([tracks.audioBytes], { type: 'audio/mp4' });
  const [videoId, audioId] = await Promise.all([
    downloadBlobWithTarget(videoBlob, videoTarget, { downloadType: 'video_fallback_video', itemId: item.id, platform: item.platform }),
    downloadBlobWithTarget(audioBlob, audioTarget, { downloadType: 'video_fallback_audio', itemId: item.id, platform: item.platform })
  ]);
  if (!videoId || !audioId) {
    await markItemDownloadFailed(item, 'fallback_track_download_failed');
    showToast('تعذّر حفظ ملفات الفيديو والصوت المنفصلة');
    return;
  }
  await registerItemDownload(item, videoId, { kind: 'fallback', target: videoTarget });
  await registerItemDownload(item, audioId, { kind: 'fallback', target: audioTarget });
  showToast('Mux failed — saved separate VIDEO and AUDIO files in Videos (check console for error)');
}

async function performClaimedDownload(item) {
  try {
    if (isVideoItem(item)) {
      showToast('Preparing video (validating streams, muxing if needed)...');
      let prepared;
      try {
        prepared = await getPreparedMedia(item);
        if (!prepared || !prepared.blob || prepared.blob.size === 0) {
          throw new Error('Prepared media is empty');
        }
      } catch (err) {
        if (err && err.fallbackTracks && err.fallbackTracks.videoBytes && err.fallbackTracks.audioBytes) {
          await downloadSeparateFallback(item, err.fallbackTracks);
          return;
        }
        throw err;
      }
      const ext = prepared.ext || 'mp4';
      const target = DP
        ? DP.buildDownloadTarget(item, { kind: 'video', ext, now: Date.now() })
        : { filename: `video.${ext}`, relativePath: `Media Collector/Videos/video.${ext}`, conflictAction: 'uniquify' };
      const downloadId = await downloadBlobWithTarget(prepared.blob, target, {
        downloadType: 'video_muxed', itemId: item.id, platform: item.platform
      });
      if (!downloadId) {
        await markItemDownloadFailed(item, 'download_start_failed');
        showToast('تعذّر بدء التحميل');
        return;
      }
      const ok = await registerItemDownload(item, downloadId, { kind: 'single', target });
      if (!ok) {
        await markItemDownloadFailed(item, 'download_registration_failed');
        showToast('تعذّر تسجيل حالة التحميل');
        return;
      }
      showToast(prepared.hasAudio
        ? 'تم بدء حفظ الفيديو في Videos'
        : 'تم بدء حفظ الفيديو (بدون صوت) في Videos');
    } else {
      const ext = getExtension(item.url, false);
      const target = DP
        ? DP.buildDownloadTarget(item, { kind: 'image', ext, now: Date.now() })
        : { filename: `image.${ext}`, relativePath: `Media Collector/Images/image.${ext}`, conflictAction: 'uniquify' };
      const cleanUrl = stripChunkParams(item.url);
      const downloadId = await downloadUrlWithTarget(cleanUrl, target, {
        downloadType: 'image_direct', itemId: item.id, platform: item.platform
      });
      if (!downloadId) {
        await markItemDownloadFailed(item, 'download_start_failed');
        showToast('تعذّر التحميل المباشر');
        return;
      }
      const ok = await registerItemDownload(item, downloadId, { kind: 'single', target });
      if (!ok) {
        await markItemDownloadFailed(item, 'download_registration_failed');
        showToast('تعذّر تسجيل حالة التحميل');
        return;
      }
      showToast('جاري استخراج الملف...');
    }
  } catch (err) {
    console.error('[Media Collector] Download failed:', {
      id: item.id,
      platform: item.platform,
      url: DownloadService ? DownloadService.redactUrlForDiagnostics(item.url) : '[redacted]',
      audioUrl: DownloadService ? DownloadService.redactUrlForDiagnostics(item.audioUrl) : '[redacted]',
      streamType: item.streamType,
      error: err
    });
    const msg = err && err.message ? err.message : 'Video download failed';
    await markItemDownloadFailed(item, msg);
    showToast(msg);
  }
}

async function processPendingDownloads() {
  if (processingPendingDownloads) return;
  processingPendingDownloads = true;
  try {
    while (true) {
      const next = images.find((it) =>
        getItemDownloadState(it) === 'downloading' &&
        it.downloadPendingStart &&
        it.downloadId == null &&
        !downloadInFlightLocal.has(it.id)
      );
      if (!next) break;

      downloadInFlightLocal.add(next.id);
      try {
        const claim = await sendBackgroundMessage({ action: 'claimPendingDownload', id: next.id });
        if (!claim) break; // background unavailable; retry on next gallery update
        if (!claim.claimed) {
          next.downloadPendingStart = false;
          if (claim.downloadState) next.downloadState = claim.downloadState;
          continue;
        }
        next.downloadPendingStart = false;
        if (claim.item && typeof claim.item === 'object') {
          Object.assign(next, claim.item);
        }
        await performClaimedDownload(next);
      } finally {
        downloadInFlightLocal.delete(next.id);
        if (images.length > 0) render();
      }
    }
  } finally {
    processingPendingDownloads = false;
  }
}

// ---- Single Download ----
async function downloadSingleImage(img) {
  if (!img) return;
  const state = getItemDownloadState(img);
  if (state === 'downloading') {
    showToast('التحميل قيد التنفيذ بالفعل');
    return;
  }
  if (state === 'downloaded') {
    showToast('تم تحميل هذا العنصر بالفعل');
    return;
  }

  const res = await sendBackgroundMessage({ action: 'beginItemDownload', id: img.id });
  if (!res || !res.success) {
    showToast('تعذّر بدء التحميل');
    return;
  }
  if (!res.started) {
    if (res.reason === 'already_downloading') showToast('التحميل قيد التنفيذ بالفعل');
    else if (res.reason === 'already_downloaded') showToast('تم تحميل هذا العنصر بالفعل');
    else showToast('تعذّر بدء التحميل');
    loadImages();
    return;
  }

  const at = Date.now();
  if (DS) {
    Object.assign(img, DS.buildDownloadPatch(img.downloadState, 'downloading', { at, requestedAt: at }));
  } else {
    img.downloadState = 'downloading';
  }
  img.downloadPendingStart = true;
  delete img.downloadId;
  render();
  if (lightboxEl.classList.contains('open')) updateLightboxContent();
  await processPendingDownloads();
}

// ---- Button Events ----
document.getElementById('btnAll').addEventListener('click', () => {
  buildAndDownloadZip(null, { mode: 'all' });
});

document.getElementById('btnSel').addEventListener('click', () => {
  buildAndDownloadZip(null, { mode: 'selected' });
});

document.getElementById('btnToggleAll').addEventListener('click', () => {
  if (selectedIds.size === images.length) selectedIds.clear();
  else selectedIds = new Set(images.map(img => img.id));
  render();
});

document.getElementById('btnClear').addEventListener('click', () => {
  if (confirm('تفريغ مساحة العمل بالكامل؟')) {
    chrome.runtime.sendMessage({ action: 'clearImages' }, () => {
      images = [];
      selectedIds.clear();
      render();
    });
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'updateGallery') loadImages();
});

// ---- Lightbox ----
const lightboxEl       = document.getElementById('lightbox');
const lightboxStage    = document.getElementById('lightboxStage');
const lightboxImg      = document.getElementById('lightboxImg');
const lightboxVideo    = document.getElementById('lightboxVideo');
const lightboxAudio    = document.getElementById('lightboxAudio');
const lightboxCounter  = document.getElementById('lightboxCounter');
const lightboxDomain   = document.getElementById('lightboxDomain');
const lightboxClose    = document.getElementById('lightboxClose');
const lightboxPrev     = document.getElementById('lightboxPrev');
const lightboxNext     = document.getElementById('lightboxNext');
const lightboxDownload = document.getElementById('lightboxDownload');

// Sync hidden <audio> track with preview <video> for separate-track DASH previews
if (lightboxVideo && lightboxAudio) {
  lightboxVideo.addEventListener('play', () => {
    if (lightboxAudio.src) {
      lightboxAudio.currentTime = lightboxVideo.currentTime;
      lightboxAudio.play().catch(() => {});
    }
  });
  lightboxVideo.addEventListener('pause', () => {
    lightboxAudio.pause();
  });
  lightboxVideo.addEventListener('seeked', () => {
    if (lightboxAudio.src) lightboxAudio.currentTime = lightboxVideo.currentTime;
  });
  lightboxVideo.addEventListener('ratechange', () => {
    lightboxAudio.playbackRate = lightboxVideo.playbackRate;
  });
  lightboxVideo.addEventListener('volumechange', () => {
    lightboxAudio.volume = lightboxVideo.volume;
    lightboxAudio.muted = lightboxVideo.muted;
  });
  lightboxVideo.addEventListener('timeupdate', () => {
    if (lightboxAudio.src && !lightboxVideo.paused && Math.abs(lightboxAudio.currentTime - lightboxVideo.currentTime) > 0.2) {
      lightboxAudio.currentTime = lightboxVideo.currentTime;
    }
  });
}

async function preparePreviewForLightbox(item, videoEl, token) {
  try {
    showToast('Preparing preview (validating/muxing stream)...');
    const prepared = await getPreparedMedia(item, { onProgress: () => {} });
    if (token !== previewRequestSeq) return;
    if (!images[lightboxIndex] || images[lightboxIndex].id !== item.id) return;
    let blobUrl = previewBlobUrls.get(item.id);
    if (!blobUrl) {
      blobUrl = URL.createObjectURL(prepared.blob);
      previewBlobUrls.set(item.id, blobUrl);
    }
    videoEl.src = blobUrl;
    if (lightboxAudio) {
      lightboxAudio.removeAttribute('src');
      lightboxAudio.load();
    }
  } catch (err) {
    if (token !== previewRequestSeq) return;
    console.error('[Media Collector] Preview preparation failed:', item.platform, item.id, err);
    showToast(err && err.message ? err.message : 'تعذّر تجهيز المعاينة');
  }
}

function stopLightboxVideo() {
  previewRequestSeq++;
  if (lightboxAudio) {
    lightboxAudio.pause();
    lightboxAudio.removeAttribute('src');
    lightboxAudio.load();
  }
  if (!lightboxVideo) return;
  lightboxVideo.pause();
  lightboxVideo.removeAttribute('src');
  lightboxVideo.load();
}

function openLightbox(index) {
  if (index < 0 || index >= images.length) return;
  lightboxIndex = index;
  updateLightboxContent();
  lightboxEl.classList.add('open');
}

function closeLightbox() {
  stopLightboxVideo();
  lightboxEl.classList.remove('open');
  lightboxIndex = -1;
}

function navigateLightbox(delta) {
  if (lightboxIndex === -1 || images.length === 0) return;
  const nextIdx = lightboxIndex + delta;
  if (nextIdx >= 0 && nextIdx < images.length) {
    stopLightboxVideo();
    lightboxIndex = nextIdx;
    updateLightboxContent();
  }
}

function updateLightboxContent() {
  const img = images[lightboxIndex];
  if (!img) return;
  if (isVideoItem(img)) {
    lightboxImg.style.display = 'none';
    lightboxVideo.style.display = 'block';
    lightboxVideo.poster = img.poster || '';
    previewRequestSeq++;
    if (needsPipelinePreview(img) || (img.expiresAt && Date.now() > img.expiresAt)) {
      stopLightboxVideo();
      lightboxVideo.style.display = 'block';
      lightboxVideo.poster = img.poster || '';
      const token = previewRequestSeq;
      preparePreviewForLightbox(img, lightboxVideo, token);
    } else {
      if (lightboxAudio) {
        lightboxAudio.removeAttribute('src');
        lightboxAudio.load();
      }
      lightboxVideo.src = stripChunkParams(img.url);
    }
  } else {
    stopLightboxVideo();
    lightboxVideo.style.display = 'none';
    lightboxImg.style.display = 'block';
    lightboxImg.src = img.url;
  }
  lightboxCounter.textContent = `${lightboxIndex + 1} / ${images.length}`;
  lightboxDomain.textContent = img.source || '';
  lightboxPrev.disabled = lightboxIndex <= 0;
  lightboxNext.disabled = lightboxIndex >= images.length - 1;
  syncLightboxDownloadButton(img);
}

lightboxClose.addEventListener('click', closeLightbox);
lightboxPrev.addEventListener('click', (e) => { e.stopPropagation(); navigateLightbox(-1); });
lightboxNext.addEventListener('click', (e) => { e.stopPropagation(); navigateLightbox(1); });
lightboxDownload.addEventListener('click', (e) => {
  e.stopPropagation();
  const img = images[lightboxIndex];
  if (img) downloadSingleImage(img);
});

lightboxEl.addEventListener('click', (e) => {
  if (e.target === lightboxEl || e.target === lightboxStage) {
    closeLightbox();
  }
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.quality-dropdown')) {
    closeAllDropdowns();
  }
});

window.addEventListener('resize', repositionOpenQualityMenus);
window.addEventListener('scroll', repositionOpenQualityMenus, true);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (document.querySelector('.quality-dropdown.open')) {
      closeAllDropdowns();
      return;
    }
    if (lightboxEl.classList.contains('open')) {
      closeLightbox();
    }
    return;
  }
  if (!lightboxEl.classList.contains('open')) return;
  if (e.key === 'ArrowLeft') navigateLightbox(-1);
  else if (e.key === 'ArrowRight') navigateLightbox(1);
});

chrome.runtime.sendMessage({ action: 'galleryReady' }, () => { void chrome.runtime.lastError; loadImages(); });