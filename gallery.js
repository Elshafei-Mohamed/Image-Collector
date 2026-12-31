let images = [];
let selectedIds = new Set();
let lightboxIndex = -1;
const variantSizeCache = new Map();
const preparedMediaCache = new Map(); // key -> { promise }
const previewBlobUrls = new Map(); // item.id -> blob URL
let previewRequestSeq = 0;

const ICONS = {
  check: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
  close: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  download: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
  preview: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`,
  chevron: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`,
  play: `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>`,
  video: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10 9 15 12 10 15 10 9"/></svg>`
};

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

function closeAllDropdowns() {
  document.querySelectorAll('.quality-dropdown.open').forEach((el) => {
    el.classList.remove('open');
    el.closest('.image-card')?.classList.remove('dropdown-open');
  });
}

// ---- Load ----
function loadImages() {
  chrome.runtime.sendMessage({ action: 'getImages' }, (res) => {
    if (res && res.images) { images = res.images; render(); }
  });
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

  metaBar.innerHTML = `
    <span class="meta-counter">TOTAL: ${images.length} ASSETS</span>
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

    const posterSrc = img.poster || videoThumbCache.get(img.id) || '';
    const viewportHtml = isVideo
      ? `${posterSrc
            ? `<img src="${posterSrc}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.opacity='0.15'">`
            : `<div class="video-poster-fallback">${ICONS.video}</div>`}
         <div class="video-play-badge">${ICONS.play}</div>
         ${durText ? `<span class="video-duration-badge">${durText}</span>` : ''}
         <span class="${trackBadgeClass}" title="${metaTitle}">${srcLabel}${img.quality ? img.quality + ' · ' : ''}${trackBadgeText}</span>`
      : `<img src="${img.url}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.opacity='0.15'">`;

    card.innerHTML = `
      <div class="card-top-controls">
        <div style="display:flex;gap:6px;pointer-events:none;">
          <div class="action-btn-circle action-checkbox ${isSel ? 'checked' : ''}">${isSel ? ICONS.check : ''}</div>
          <div class="action-btn-circle btn-preview" title="معاينة">${ICONS.preview}</div>
        </div>
        <div class="action-btn-circle btn-trash" data-id="${img.id}">${ICONS.close}</div>
      </div>
      <div class="card-viewport">
        ${viewportHtml}
      </div>
      <div class="card-footer-panel">
        <span class="card-source-domain" title="${img.source}">${img.source}</span>
        ${hasVariants ? `
          <div class="quality-dropdown">
            <button type="button" class="quality-trigger" title="اختيار الجودة">
              <span class="quality-trigger-label"></span>
              ${ICONS.chevron}
            </button>
            <div class="quality-menu"></div>
          </div>
        ` : ''}
        <button class="btn-download-icon" title="تحميل مباشر">${ICONS.download}</button>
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
        triggerLabel.textContent = formatTriggerLabel(current);
        menuEl.innerHTML = '';

        buckets.forEach((bucket) => {
          const isCurrent = bucket.url === current.url;
          const opt = document.createElement('button');
          opt.type = 'button';
          opt.className = 'quality-option' + (isCurrent ? ' selected' : '');
          opt.innerHTML = `
            <span class="quality-option-text">${formatOptionLabel(bucket)}</span>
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

        if (!sizesRequested) {
          sizesRequested = true;
          buckets.forEach((bucket) => {
            fetchVariantSize(bucket.url).then(() => renderMenuOptions());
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

function getBatchName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `ImageCollector_${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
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
async function buildAndDownloadZip(targetImages) {
  if (!window.JSZip) {
    showToast('JSZip غير موجودة، تأكد من تحميل jszip.min.js');
    return;
  }

  if (targetImages.length === 0) return;

  // صورة واحدة → تنزيل مباشر بدون ZIP
  if (targetImages.length === 1) {
    downloadSingleImage(targetImages[0]);
    return;
  }

  showToast(`جاري تجميع ${targetImages.length} صورة داخل ZIP...`);

  const zip      = new JSZip();
  const folder   = zip.folder(getBatchName());
  const counters = {};
  let completed  = 0;
  const failures = [];

  const fetches = targetImages.map(async (img) => {
    const domain  = cleanDomain(img.source);
    if (!counters[domain]) counters[domain] = 0;
    counters[domain]++;
    const idx  = String(counters[domain]).padStart(2, '0');

    let blob = null;
    let ext = getExtension(img.url, isVideoItem(img));
    if (isVideoItem(img)) {
      try {
        const prepared = await getPreparedMedia(img, { onProgress: () => {} });
        blob = prepared.blob;
        ext = prepared.ext || 'mp4';
      } catch (err) {
        console.error('[Media Collector] Video ZIP item failed:', img.platform, img.id, err);
        failures.push({ id: img.id, platform: img.platform, error: err && err.message ? err.message : String(err) });
      }
    } else {
      blob = await fetchBlob(img.url);
      if (!blob) failures.push({ id: img.id, error: 'image fetch failed' });
    }
    completed++;
    const name = `${domain}_${idx}_ImageCollector.${ext}`;
    if (blob) {
      folder.file(name, blob);
    }
    showToast(`جاري تحميل الملفات... ${completed}/${targetImages.length}`);
  });

  await Promise.all(fetches);

  if (failures.length === targetImages.length) {
    console.error('[Media Collector] ZIP export failed for all items', failures);
    showToast(`فشل تصدير كل العناصر: ${failures[0].error || 'unknown error'}`);
    return;
  }

  const zipBlob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  }, (meta) => {
    if (meta.percent < 100) {
      showToast(`ضغط الملفات... ${Math.round(meta.percent)}%`);
    }
  });

  const url = URL.createObjectURL(zipBlob);
  const a   = document.createElement('a');
  a.href     = url;
  a.download = `${getBatchName()}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);

  if (failures.length > 0) {
    console.error('[Media Collector] ZIP export had failures', failures);
    showToast(`تم تصدير ${targetImages.length - failures.length} من ${targetImages.length} — فشل ${failures.length}: ${failures[0].error || 'unknown error'}`);
  } else {
    showToast(`تم تصدير ${targetImages.length} صورة بنجاح`);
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

function downloadBlobAs(blob, filename) {
  return new Promise((resolve) => {
    const blobUrl = URL.createObjectURL(blob);
    chrome.downloads.download({ url: blobUrl, filename, saveAs: false }, (id) => {
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      if (!id) showToast('تعذّر بدء التحميل');
      resolve(id);
    });
  });
}

function downloadSeparateFallback(item, tracks) {
  // Explicit mux-failure fallback ONLY: both tracks were already validated as real media.
  const domain = cleanDomain(item.source);
  const ts = Date.now();
  const videoName = `ImageCollector/Single/${domain}_${ts}_video.mp4`;
  const audioName = `ImageCollector/Single/${domain}_${ts}_audio.m4a`;
  console.error('[Media Collector] MUX FAILED — explicit two-file fallback (video + audio):', {
    id: item.id,
    platform: item.platform,
    videoUrl: item.url,
    audioUrl: item.audioUrl
  });
  const videoBlob = new Blob([tracks.videoBytes], { type: 'video/mp4' });
  const audioBlob = new Blob([tracks.audioBytes], { type: 'audio/mp4' });
  downloadBlobAs(videoBlob, videoName);
  downloadBlobAs(audioBlob, audioName);
  showToast('Mux failed — saved separate VIDEO and AUDIO files (check console for error)');
}

async function downloadVideoItem(img) {
  try {
    showToast('Preparing video (validating streams, muxing if needed)...');
    const prepared = await getPreparedMedia(img);
    if (!prepared || !prepared.blob || prepared.blob.size === 0) {
      throw new Error('Prepared media is empty');
    }
    const ext = prepared.ext || 'mp4';
    const domain = cleanDomain(img.source);
    const filename = `ImageCollector/Single/${domain}_${Date.now()}_ImageCollector.${ext}`;
    await downloadBlobAs(prepared.blob, filename);
    showToast(prepared.hasAudio
      ? 'Saved single MP4 file with audio'
      : 'Saved single video file (no audio)');
  } catch (err) {
    console.error('[Media Collector] Video download failed:', {
      id: img.id,
      platform: img.platform,
      url: img.url,
      audioUrl: img.audioUrl,
      streamType: img.streamType,
      error: err
    });
    if (err && err.fallbackTracks && err.fallbackTracks.videoBytes && err.fallbackTracks.audioBytes) {
      downloadSeparateFallback(img, err.fallbackTracks);
      return;
    }
    const msg = err && err.message ? err.message : 'Video download failed';
    showToast(msg);
  }
}

// ---- Single Download ----
function downloadSingleImage(img) {
  if (isVideoItem(img)) {
    downloadVideoItem(img);
    return;
  }

  const domain = cleanDomain(img.source);
  const ext    = getExtension(img.url, false);
  const ts     = Date.now();
  const cleanUrl = stripChunkParams(img.url);
  const name = `ImageCollector/Single/${domain}_${ts}_ImageCollector.${ext}`;

  chrome.downloads.download({ url: cleanUrl, filename: name, saveAs: false },
    (id) => { if (!id) showToast('تعذّر التحميل المباشر'); }
  );
  showToast('جاري استخراج الملف...');
}

// ---- Button Events ----
document.getElementById('btnAll').addEventListener('click', () => {
  buildAndDownloadZip(images);
});

document.getElementById('btnSel').addEventListener('click', () => {
  buildAndDownloadZip(images.filter(img => selectedIds.has(img.id)));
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

loadImages();