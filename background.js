importScripts('lib/media-utils.js', 'lib/media-identity-resolver.js', 'lib/download-state.js');
const MCUtils = self.MediaCollectorUtils;
const MCResolver = self.MediaCollectorIdentityResolver;
const MCDownloadState = self.MediaCollectorDownloadState;

let galleryTabId = null;
let collectedImages = [];
let downloadOperations = {};
let downloadDiagnostics = [];
const detectedMediaByTab = new Map();
const debugRequestsByTab = new Map();
const tabPageUrlMap = new Map();
const tabFingerprintMap = new Map();
const hlsInspectCache = new Map();

// Restore detected media & debug logs from chrome.storage.session on SW wake
chrome.storage.session?.get(['detectedMediaByTab', 'debugRequestsByTab', 'tabPageUrlMap', 'tabFingerprintMap'], (res) => {
  if (res?.detectedMediaByTab) {
    Object.entries(res.detectedMediaByTab).forEach(([tabId, list]) => {
      detectedMediaByTab.set(Number(tabId), list);
    });
  }
  if (res?.debugRequestsByTab) {
    Object.entries(res.debugRequestsByTab).forEach(([tabId, list]) => {
      debugRequestsByTab.set(Number(tabId), list);
    });
  }
  if (res?.tabPageUrlMap) {
    Object.entries(res.tabPageUrlMap).forEach(([tabId, url]) => {
      tabPageUrlMap.set(Number(tabId), url);
    });
  }
  if (res?.tabFingerprintMap) {
    Object.entries(res.tabFingerprintMap).forEach(([tabId, fp]) => {
      tabFingerprintMap.set(Number(tabId), fp);
    });
  }
});

let sessionSyncTimer = null;
function persistSessionState() {
  if (!chrome.storage.session) return;
  clearTimeout(sessionSyncTimer);
  sessionSyncTimer = setTimeout(() => {
    chrome.storage.session.set({
      detectedMediaByTab: Object.fromEntries(detectedMediaByTab),
      debugRequestsByTab: Object.fromEntries(debugRequestsByTab),
      tabPageUrlMap: Object.fromEntries(tabPageUrlMap),
      tabFingerprintMap: Object.fromEntries(tabFingerprintMap)
    });
  }, 150);
}

// ============================================
// PHASE 2: Network Sniffer (Observe-only, top-level for MV3 SW wakeup)
// ============================================
const CHUNK_PARAMS = ['range', 'bytestart', 'byteend'];

function normalizeMediaUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    CHUNK_PARAMS.forEach((p) => u.searchParams.delete(p));
    return u.toString();
  } catch {
    return rawUrl;
  }
}

function isSegmentUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const path = u.pathname.toLowerCase();
    // Do NOT ignore DASH bytestart/byteend chunks on Meta CDNs
    if (u.searchParams.has('bytestart') || u.searchParams.has('byteend')) return false;
    return path.endsWith('.ts') || path.endsWith('.m4s');
  } catch {
    return false;
  }
}

function decodeEfg(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const efg = u.searchParams.get('efg');
    if (!efg) return null;
    const b64 = efg.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const json = atob(padded);
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function parseExpiryFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    // Meta CDN hex unix seconds param: oe=6773F1A0
    const oe = u.searchParams.get('oe');
    if (oe && /^[0-9a-fA-F]{8}$/.test(oe)) {
      return parseInt(oe, 16) * 1000;
    }
    for (const p of ['expire', 'exp', 'Expires', 'expires']) {
      const val = u.searchParams.get(p);
      if (val && /^\d{9,13}$/.test(val)) {
        const n = parseInt(val, 10);
        return n > 1e12 ? n : n * 1000;
      }
    }
  } catch {}
  return null;
}

function parseDurationFromEfg(efg) {
  if (!efg) return null;
  if (Number.isFinite(efg.duration_s) && efg.duration_s > 0) return Number(efg.duration_s);
  if (Number.isFinite(efg.duration) && efg.duration > 0) {
    return efg.duration > 600 ? efg.duration / 1000 : Number(efg.duration);
  }
  if (Number.isFinite(efg.video_duration_ms) && efg.video_duration_ms > 0) {
    return efg.video_duration_ms / 1000;
  }
  return null;
}

function parseResolutionFromEfg(efg) {
  const tag = String(efg?.vencode_tag || '');
  const wh = tag.match(/(\d{3,4})x(\d{3,4})/i);
  if (wh) return { width: parseInt(wh[1], 10), height: parseInt(wh[2], 10) };
  const p = tag.match(/(\d{3,4})p/i);
  if (p) return { width: null, height: parseInt(p[1], 10) };
  return { width: null, height: null };
}

function isAdAsset(rawUrl, efg) {
  const lower = rawUrl.toLowerCase();
  if (
    lower.includes('doubleclick.') ||
    lower.includes('googlesyndication.') ||
    lower.includes('adsrvr.') ||
    /[?&](is_ad=1|ad_id=|ad_type=|ad_client=)/i.test(lower) ||
    /\/(ads|adserver|preroll)\//i.test(lower)
  ) {
    return true;
  }
  if (efg && (efg.is_ad || efg.ad_id || String(efg.vencode_tag || '').toLowerCase().includes('_ad_'))) {
    return true;
  }
  return false;
}

function extractAssetId(rawUrl, efg) {
  if (efg) {
    const id = efg.xpv_asset_id || efg.asset_id || efg.video_id;
    if (id != null && String(id).trim() !== '') return String(id);
  }
  try {
    const u = new URL(rawUrl);
    const qId = u.searchParams.get('xpv_asset_id') || u.searchParams.get('asset_id');
    if (qId) return String(qId);
    // HLS playlists group by manifest URL path
    if (u.pathname.toLowerCase().includes('.m3u8')) {
      return `hls:${u.host}${u.pathname}`;
    }
    // Fallback: filename stem (without extension) if distinct
    const parts = u.pathname.split('/').filter(Boolean);
    const file = parts[parts.length - 1] || '';
    const stem = file.replace(/\.(mp4|m4v|webm|mov|m3u8)$/i, '');
    if (stem.length >= 6) return `${u.host}/${stem}`;
    return `${u.host}${u.pathname}`;
  } catch {
    return rawUrl;
  }
}

function parseQualityFromEfg(efg, rawUrl) {
  const tag = String(efg?.vencode_tag || '');
  const m = tag.match(/(\d{3,4})p/i);
  if (m) return `${m[1]}p`;
  const wh = tag.match(/(\d{3,4})x(\d{3,4})/i);
  if (wh) return `${Math.min(parseInt(wh[1], 10), parseInt(wh[2], 10))}p`;
  if (efg?.bitrate) return `${Math.round(efg.bitrate / 1000)}k`;
  const urlM = String(rawUrl || '').match(/(\d{3,4})p/i);
  if (urlM) return `${urlM[1]}p`;
  return null;
}

function detectTrackType(rawUrl, contentType, efg) {
  // 1. Decoded efg.vencode_tag (highest priority on Meta CDNs)
  if (efg && efg.vencode_tag) {
    const tag = String(efg.vencode_tag).toLowerCase();
    if (tag.includes('audio') || tag.includes('heaac') || tag.includes('aac') || tag.includes('opus')) {
      return 'audio';
    }
    if (
      tag.includes('avc1') || tag.includes('h264') || tag.includes('vp9') ||
      tag.includes('av01') || tag.includes('hevc') || /\d{3,4}p/.test(tag) ||
      tag.includes('baseline') || tag.includes('main') || tag.includes('high') ||
      tag.includes('dash_') || tag.includes('progressive')
    ) {
      return 'video';
    }
  }

  // 2. URL mime/codec params
  const lower = rawUrl.toLowerCase();
  if (lower.includes('mime=audio') || lower.includes('audio%2fmp4') || lower.includes('mp4a') || lower.includes('opus')) {
    return 'audio';
  }
  if (lower.includes('mime=video') || lower.includes('video%2fmp4') || lower.includes('avc1') || lower.includes('vp9') || lower.includes('av01')) {
    return 'video';
  }

  // 3. Response content-type
  const ct = (contentType || '').toLowerCase();
  if (ct.startsWith('audio/')) return 'audio';
  if (ct.startsWith('video/')) return 'video';

  return 'unknown';
}

function inspectHlsPlaylist(rawUrl) {
  if (hlsInspectCache.has(rawUrl)) return hlsInspectCache.get(rawUrl);
  const promise = (async () => {
    try {
      const res = await fetch(rawUrl, { credentials: 'include', cache: 'no-store' });
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const contentType = res.headers.get('content-type') || '';
      const text = await res.text();
      const checked = MCUtils.validateManifestText(text, contentType);
      if (!checked.ok) return { ok: false, error: checked.reason };
      const master = MCUtils.parseHlsMaster(text, rawUrl);
      if (master.isMaster) {
        if (master.variants.length === 0) {
          return {
            ok: false,
            drop: true,
            reason: master.sawIframeStream ? 'I-frame trickplay playlist' : 'audio-only HLS master'
          };
        }
        const top = master.variants[0];
        const audioRend = MCUtils.selectAudioRendition(master.audioGroups, top.audioGroup);
        const childUrls = new Set();
        master.variants.forEach((v) => childUrls.add(v.url));
        Object.values(master.audioGroups).forEach((list) => {
          list.forEach((r) => { if (r.uri) childUrls.add(r.uri); });
        });
        return {
          ok: true,
          kind: 'master',
          hasAudio: Boolean(audioRend && audioRend.uri) || MCUtils.hasAudioCodec(top.codecs),
          topVariant: { url: top.url, label: top.label, width: top.width, height: top.height, bandwidth: top.bandwidth, audioGroup: top.audioGroup, codecs: top.codecs },
          audioUrl: audioRend && audioRend.uri ? audioRend.uri : null,
          variants: master.variants.slice(0, 12).map((v) => ({ url: v.url, label: v.label, width: v.width, height: v.height, bandwidth: v.bandwidth, audioGroup: v.audioGroup })),
          childUrls: [...childUrls]
        };
      }

      const media = MCUtils.parseHlsMedia(text, rawUrl);
      if (media.isIframeOnly) return { ok: false, drop: true, reason: 'I-frame trickplay media playlist' };
      let pathAndQuery = rawUrl.toLowerCase();
      try {
        const u = new URL(rawUrl);
        pathAndQuery = (u.pathname + u.search).toLowerCase();
      } catch {}
      const looksAudio = /(?:^|[/_.?&=-])(audio|aac|mp4a)(?:[/_.?&=-]|$)/i.test(pathAndQuery) &&
        !/(?:^|[/_.?&=-])video(?:[/_.?&=-]|$)/i.test(pathAndQuery);
      if (looksAudio) return { ok: false, drop: true, reason: 'audio-only media playlist' };
      return {
        ok: true,
        kind: 'media',
        isMaster: false,
        segmentCount: media.segments.length,
        endList: media.endList,
        hasAudio: null
      };
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  })();
  hlsInspectCache.set(rawUrl, promise);
  return promise;
}

function applyHlsInspection(tabId, normalizedUrl) {
  inspectHlsPlaylist(normalizedUrl).then((info) => {
    const list = detectedMediaByTab.get(tabId);
    if (!list) return;
    const idx = list.findIndex((it) => it.url === normalizedUrl);
    if (idx < 0) return;
    const item = list[idx];

    if (info && info.drop) {
      list.splice(idx, 1);
      detectedMediaByTab.set(tabId, list);
      persistSessionState();
      return;
    }
    if (!info || !info.ok) return; // keep as fallback; download pipeline will validate

    item.hlsInfo = info;
    item.type = 'hls';
    if (info.kind === 'master') {
      item.track = 'video';
      item.isMaster = true;
      item.hasAudio = Boolean(info.hasAudio);
      item.quality = info.topVariant?.label || item.quality || null;
      item.width = info.topVariant?.width || item.width || null;
      item.height = info.topVariant?.height || item.height || null;
      item.videoWidth = info.topVariant?.width || null;
      item.videoHeight = info.topVariant?.height || null;
      if (info.audioUrl) item.resolvedAudioUrl = info.audioUrl;
      if (Array.isArray(info.childUrls) && info.childUrls.length > 0) {
        const childSet = new Set(info.childUrls);
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i] !== item && childSet.has(list[i].url)) list.splice(i, 1);
        }
      }
    } else {
      item.isMaster = false;
      if (item.hasAudio == null) item.hasAudio = null;
    }
    detectedMediaByTab.set(tabId, list);
    persistSessionState();
  }).catch(() => {});
}

function classifyMedia(rawUrl, contentType, efg) {
  const ct = (contentType || '').toLowerCase();
  let path = '';
  let hasByteRange = false;
  try {
    const u = new URL(rawUrl);
    path = u.pathname.toLowerCase();
    hasByteRange = u.searchParams.has('bytestart') || u.searchParams.has('byteend');
  } catch {}

  if (path.includes('.m3u8') || ct.includes('application/vnd.apple.mpegurl') || ct.includes('application/x-mpegurl')) {
    return { type: 'hls', track: 'video', isDash: false };
  }
  const hasMediaExt = /\.(mp4|m4v|webm|mov)(\/|$)/i.test(path);
  if (hasMediaExt || ct.startsWith('video/') || ct.startsWith('audio/') || hasByteRange) {
    return { type: 'file', track: detectTrackType(rawUrl, ct, efg), isDash: hasByteRange };
  }
  return null;
}

function buildDebugEntry(details, contentType, classified, assetId, efg, duration, isAd) {
  let hostPath = details.url;
  try {
    const u = new URL(details.url);
    hostPath = u.host + u.pathname;
  } catch {}
  return {
    hostPath,
    type: details.type,
    track: classified.track,
    assetId,
    duration,
    isAd,
    efg: efg ? { vencode_tag: efg.vencode_tag, xpv_asset_id: efg.xpv_asset_id, bitrate: efg.bitrate } : null,
    contentType: (contentType || '').split(';')[0].trim() || 'unknown',
    timestamp: Date.now()
  };
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || !details.url) return;

    let contentType = '';
    let contentLength = null;
    if (details.responseHeaders) {
      for (const h of details.responseHeaders) {
        const name = (h.name || '').toLowerCase();
        if (name === 'content-type') contentType = h.value || '';
        else if (name === 'content-length') {
          const parsed = parseInt(h.value || '', 10);
          if (Number.isFinite(parsed) && parsed > 0) contentLength = parsed;
        }
      }
    }

    const efg = decodeEfg(details.url);
    const classified = classifyMedia(details.url, contentType, efg);
    if (!classified) return;

    const assetId = extractAssetId(details.url, efg);
    const duration = parseDurationFromEfg(efg);
    const res = parseResolutionFromEfg(efg);
    const isAd = isAdAsset(details.url, efg);

    // Record last 20 media-like requests per tab for diagnostics
    const dbg = debugRequestsByTab.get(details.tabId) || [];
    dbg.unshift(buildDebugEntry(details, contentType, classified, assetId, efg, duration, isAd));
    if (dbg.length > 20) dbg.length = 20;
    debugRequestsByTab.set(details.tabId, dbg);

    // Never collect unknown tracks or standalone segments
    if (classified.track === 'unknown' || isSegmentUrl(details.url)) {
      persistSessionState();
      return;
    }

    const normalizedUrl = normalizeMediaUrl(details.url);
    const list = detectedMediaByTab.get(details.tabId) || [];
    const now = Date.now();
    const existing = list.find((item) => item.url === normalizedUrl);
    if (existing) {
      existing.lastSeen = now;
      if (!existing.contentLength && contentLength) existing.contentLength = contentLength;
      if (!existing.duration && duration) existing.duration = duration;
      if (existing.type === 'hls' && !existing.hlsInfo) applyHlsInspection(details.tabId, normalizedUrl);
      persistSessionState();
      if (classified.track === 'audio' && assetId) {
        attachLateAudioTrack(details.tabId, normalizedUrl, assetId);
      }
      return;
    }

    let source = 'unknown';
    try { source = new URL(details.initiator || details.url).hostname; } catch {}

    list.unshift({
      url: normalizedUrl,
      assetId,
      type: classified.type,
      track: classified.track,
      isDash: classified.isDash,
      isAd,
      quality: parseQualityFromEfg(efg, details.url),
      width: res.width,
      height: res.height,
      bitrate: Number.isFinite(efg?.bitrate) ? efg.bitrate : null,
      duration,
      expiresAt: parseExpiryFromUrl(normalizedUrl),
      pageUrl: tabPageUrlMap.get(details.tabId) || null,
      mimeType: contentType.split(';')[0].trim(),
      contentLength,
      source,
      sourcePath: 'sniffer',
      identitySource: 'sniffer-fallback',
      frameId: details.frameId != null ? details.frameId : null,
      documentId: details.documentId || null,
      timestamp: now,
      lastSeen: now
    });

    if (list.length > 80) list.length = 80;
    detectedMediaByTab.set(details.tabId, list);
    persistSessionState();

    if (classified.type === 'hls') applyHlsInspection(details.tabId, normalizedUrl);

    // Problem 3: Auto-attach late audio track to already-collected gallery item of same assetId
    // Guard against cross-tab/old-page identity contamination: only enrich a video collected from
    // the same tab and (when known) the same page route.
    if (classified.track === 'audio' && assetId) {
      attachLateAudioTrack(details.tabId, normalizedUrl, assetId);
    }
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] },
  ['responseHeaders']
);

function attachLateAudioTrack(tabId, normalizedUrl, assetId) {
  let updated = false;
  const currentTabUrl = tabPageUrlMap.get(tabId) || null;
  for (const item of collectedImages) {
    if (item.type !== 'video' || item.assetId !== assetId || item.audioUrl) continue;
    if (item.sourceTabId != null && item.sourceTabId !== tabId) continue;
    if (item.pageUrl && currentTabUrl && MCResolver) {
      if (MCResolver.normalizePageKey(item.pageUrl) !== MCResolver.normalizePageKey(currentTabUrl)) continue;
    }
    item.audioUrl = normalizedUrl;
    updated = true;
  }
  if (updated) {
    chrome.storage.local.set({ collectedImages });
    notifyGalleryUpdated();
  }
}

function scoreAssetAgainstFingerprint(asset, fp) {
  let score = 0;
  const reasons = [];

  if (asset.isAd) {
    score -= 100;
    reasons.push('ad:-100');
  }
  if (!asset.isActive) {
    score -= 25;
    reasons.push('inactive:-25');
  }

  if (fp) {
    // Primary: duration match (tolerance max(0.5s, 10% of duration))
    if (Number.isFinite(asset.duration) && Number.isFinite(fp.duration) && fp.duration > 0) {
      const tol = Math.max(0.5, fp.duration * 0.10);
      const diff = Math.abs(asset.duration - fp.duration);
      if (diff <= tol) {
        score += 100;
        reasons.push(`dur:+100(${diff.toFixed(2)}s)`);
      } else if (diff <= tol * 2.5) {
        score += 50;
        reasons.push(`dur:+50(${diff.toFixed(2)}s)`);
      } else if (diff > Math.max(2.5, tol * 4)) {
        score -= 60;
        reasons.push(`dur:-60(${diff.toFixed(2)}s)`);
      }
    }

    // Secondary: resolution / aspect match
    if (Number.isFinite(fp.videoHeight) && fp.videoHeight > 0 && Number.isFinite(asset.height) && asset.height > 0) {
      if (asset.height === fp.videoHeight) {
        score += 40;
        reasons.push(`res:+40(${asset.height}p)`);
      } else if (Math.abs(asset.height - fp.videoHeight) <= 120) {
        score += 15;
        reasons.push('res:+15');
      }
    }

    // Penalize preloads whose first request happened well before current video became visible
    if (Number.isFinite(fp.visibleSince) && Number.isFinite(asset.timestamp) && asset.timestamp < fp.visibleSince - 1500) {
      score -= 15;
      reasons.push('preload:-15');
    }

    // Tertiary: segment activity while visible/playing (NOT sole criterion)
    const ageMs = Date.now() - (asset.lastSeen || 0);
    if (fp.playing && ageMs < 10000) {
      score += 20;
      reasons.push('act:+20');
    } else if (ageMs < 5000) {
      score += 5;
      reasons.push('act:+5');
    }
  } else {
    // No fingerprint available yet — slight preference for non-ad active assets
    if (asset.isActive) score += 10;
  }

  return { score, reason: reasons.join(' ') || 'no-fp' };
}

function getPairedDetectedItems(tabId, overrideFp = null, options = {}) {
  const list = detectedMediaByTab.get(tabId) || [];
  const currentPageUrl = tabPageUrlMap.get(tabId) || null;
  const fp = overrideFp || tabFingerprintMap.get(tabId) || null;
  const limit = options.limit != null ? options.limit : 10;

  // Group strictly by assetId — never merge tracks from different assets
  const groups = new Map();
  for (const item of list) {
    if (item.track === 'unknown') continue;
    const key = item.assetId ? `${item.assetId}|${item.pageUrl || ''}` : item.url;
    if (!groups.has(key)) {
      groups.set(key, { videoVariants: [], audio: null, lastSeen: 0, firstSeen: 0, isAd: false, pageUrl: null, assetId: item.assetId || null });
    }
    const g = groups.get(key);
    if (!g.assetId && item.assetId) g.assetId = item.assetId;
    const seen = item.lastSeen || item.timestamp || 0;
    if (seen > g.lastSeen) g.lastSeen = seen;
    const ts = item.timestamp || item.lastSeen || 0;
    if (ts && (!g.firstSeen || ts < g.firstSeen)) g.firstSeen = ts;
    if (item.isAd) g.isAd = true;
    if (item.pageUrl) g.pageUrl = item.pageUrl;

    if (item.track === 'audio') {
      if (!g.audio || (item.bitrate || 0) > (g.audio.bitrate || 0) || seen > (g.audio.lastSeen || 0)) {
        g.audio = item;
      }
    } else {
      const dup = g.videoVariants.find((v) => v.url === item.url);
      if (!dup) g.videoVariants.push(item);
    }
  }

  const results = [];
  for (const [groupKey, g] of groups.entries()) {
    // Audio track alone is never a collectable item
    if (g.videoVariants.length === 0) continue;

    // Sort quality variants highest first (height, then bitrate, then contentLength)
    g.videoVariants.sort((a, b) =>
      ((b.height || 0) - (a.height || 0)) ||
      ((b.bitrate || 0) - (a.bitrate || 0)) ||
      ((b.contentLength || 0) - (a.contentLength || 0))
    );

    const best = g.videoVariants[0];
    const variants = g.videoVariants.map((v) => ({
      url: v.url,
      label: v.quality || (v.height ? `${v.height}p` : (v.type === 'hls' ? 'HLS' : 'Source'))
    }));

    const isActive = !currentPageUrl || !g.pageUrl ||
      (MCResolver && typeof MCResolver.normalizePageKey === 'function'
        ? MCResolver.normalizePageKey(g.pageUrl) === MCResolver.normalizePageKey(currentPageUrl)
        : g.pageUrl === currentPageUrl);
    const isHlsMaster = best.type === 'hls' && best.hlsInfo && best.hlsInfo.kind === 'master';
    let hasAudio;
    let audioPending = false;
    if (isHlsMaster) {
      hasAudio = Boolean(best.hlsInfo.hasAudio);
    } else if (typeof best.hasAudio === 'boolean') {
      hasAudio = best.hasAudio;
    } else if (best.type === 'hls') {
      hasAudio = best.hlsInfo && best.hlsInfo.hasAudio === false ? false : true;
    } else {
      hasAudio = !best.isDash || Boolean(g.audio);
      if (!hasAudio && best.isDash && !g.audio) {
        // Could be a split DASH asset whose audio hasn't been observed yet.
        audioPending = true;
      }
    }
    if (best.isDash && !best.audioUrl && !g.audio && !isHlsMaster && best.hasAudio !== false) {
      audioPending = true;
    }
    const status = audioPending
      ? 'waiting: play a few seconds for audio'
      : (hasAudio ? 'video+audio ready' : 'no audio (video only)');

    const asset = {
      ...best,
      assetId: g.assetId || groupKey,
      variants,
      isAd: g.isAd || Boolean(best.isAd),
      isActive,
      hasAudio,
      audioPending,
      audioUrl: g.audio ? g.audio.url : (best.audioUrl || best.resolvedAudioUrl || null),
      status,
      isActive,
      firstSeen: g.firstSeen || best.timestamp || null,
      lastSeen: g.lastSeen
    };

    const scored = scoreAssetAgainstFingerprint(asset, fp);
    asset.matchScore = scored.score;
    asset.matchReason = scored.reason;
    results.push(asset);
  }

  // Sort by match score (when fingerprint exists), then newest activity
  results.sort((a, b) => (b.matchScore - a.matchScore) || ((b.lastSeen || 0) - (a.lastSeen || 0)));

  // Mark top non-ad scored asset as onScreen if score >= 15 and fingerprint exists
  if (fp && results.length > 0) {
    const top = results.find((r) => !r.isAd && r.matchScore >= 15);
    if (top) top.onScreen = true;
  }

  return results.slice(0, limit);
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    const prevUrl = tabPageUrlMap.get(tabId);
    if (prevUrl && prevUrl !== changeInfo.url) {
      // Full navigation clears old assets; SPA hash/path push marks previous assets inactive
      if (changeInfo.status === 'loading') {
        detectedMediaByTab.delete(tabId);
        debugRequestsByTab.delete(tabId);
        tabFingerprintMap.delete(tabId);
      }
    }
    tabPageUrlMap.set(tabId, changeInfo.url);
    persistSessionState();
  } else if (tab?.url && !tabPageUrlMap.has(tabId)) {
    tabPageUrlMap.set(tabId, tab.url);
  }
});

function inferPlatformFromItem(rawItem) {
  if (rawItem.platform) return rawItem.platform;
  const candidates = [rawItem.source, rawItem.pageUrl];
  try { candidates.push(new URL(rawItem.url).hostname); } catch {}
  for (const c of candidates) {
    const h = String(c || '').toLowerCase();
    const is = (d) => h === d || h.endsWith('.' + d) || h.includes(d);
    if (is('instagram.com')) return 'instagram';
    if (is('facebook.com')) return 'facebook';
    if (is('threads.net') || is('threads.com')) return 'threads';
    if (is('tiktok.com')) return 'tiktok';
    if (is('x.com') || is('twitter.com')) return 'x';
    if (is('reddit.com') || is('v.redd.it')) return 'reddit';
    if (is('pinterest.com') || is('pin.it')) return 'pinterest';
    if (is('linkedin.com')) return 'linkedin';
  }
  return rawItem.source || 'unknown';
}

function findCollectedVideoDuplicate(rawItem) {
  const videoUrl = rawItem.videoUrl || rawItem.url;
  if (!videoUrl) return null;
  const canonicalKey = rawItem.canonicalMediaKey || rawItem.identityKey ||
    (MCResolver && typeof MCResolver.stableIdentityKey === 'function' ? MCResolver.stableIdentityKey(rawItem) : null);
  return collectedImages.find((img) => {
    if (!img) return false;
    if (img.url === videoUrl) return true;
    if (img.videoUrl && img.videoUrl === videoUrl) return true;
    if (rawItem.assetId && img.assetId && img.assetId === rawItem.assetId && img.platform === (rawItem.platform || img.platform)) return true;
    if (canonicalKey && img.canonicalMediaKey && img.canonicalMediaKey === canonicalKey) return true;
    if (img.type === 'video' && rawItem.type === 'video' && MCResolver &&
      (img.canonicalMediaKey || rawItem.canonicalMediaKey || img.mediaId || rawItem.mediaId)) {
      try { if (MCResolver.isSameMediaIdentity(img, rawItem)) return true; } catch {}
    }
    return false;
  }) || null;
}

function addCollectedVideoItem(rawItem, fallbackSource = 'unknown', sourceTabId = null) {
  const videoUrl = rawItem.videoUrl || rawItem.url;
  if (!videoUrl) return false;
  const canonicalKey = rawItem.canonicalMediaKey || rawItem.identityKey ||
    (MCResolver && typeof MCResolver.stableIdentityKey === 'function' ? MCResolver.stableIdentityKey(rawItem) : null);
  if (findCollectedVideoDuplicate(rawItem)) return false;

  const rawVariants = Array.isArray(rawItem.variants) && rawItem.variants.length > 0
    ? rawItem.variants
    : [{ url: videoUrl, label: rawItem.streamType === 'hls' || rawItem.type === 'hls' ? 'HLS' : (rawItem.quality || 'Source') }];

  const variants = rawVariants
    .filter((v) => v && v.url)
    .map((v) => {
      const out = {
        url: v.url,
        label: v.label || rawItem.quality || 'Source'
      };
      if (v.audioUrl != null) out.audioUrl = v.audioUrl;
      if (v.streamType) out.streamType = v.streamType;
      if (v.isDash != null) out.isDash = Boolean(v.isDash);
      if (v.hasAudio != null) out.hasAudio = Boolean(v.hasAudio);
      if (v.quality) out.quality = v.quality;
      if (Number.isFinite(v.width)) out.width = v.width;
      if (Number.isFinite(v.height)) out.height = v.height;
      if (Number.isFinite(v.bitrate)) out.bitrate = v.bitrate;
      if (v.dashUrl) out.dashUrl = v.dashUrl;
      return out;
    });
  if (variants.length === 0) variants.push({ url: videoUrl, label: rawItem.quality || 'Source' });

  const streamType = rawItem.streamType ||
    (rawItem.type === 'hls' ? 'hls' :
      (rawItem.audioUrl && rawItem.isDash ? 'separate' :
        (rawItem.isDash ? 'dash' : 'progressive')));
  const isHls = streamType === 'hls';
  const isDash = Boolean(rawItem.isDash) || streamType === 'dash' || streamType === 'separate';
  const sourcePath = rawItem.sourcePath || 'extractor';
  const identitySource = rawItem.identitySource || (sourcePath === 'sniffer' ? 'sniffer-fallback' : 'url');
  const audioPending = Boolean(rawItem.audioPending || (rawItem.status && String(rawItem.status).startsWith('waiting')));
  const hasAudio = rawItem.hasAudio === false && !audioPending ? false : true;
  const platform = inferPlatformFromItem(rawItem);
  const expiresAt = rawItem.expiresAt ||
    (MCUtils && MCUtils.parseExpiryFromUrl ? MCUtils.parseExpiryFromUrl(videoUrl) : null) ||
    (rawItem.audioUrl && MCUtils && MCUtils.parseExpiryFromUrl ? MCUtils.parseExpiryFromUrl(rawItem.audioUrl) : null) ||
    null;

  const item = {
    id: Date.now() + '_' + Math.random().toString(36).substr(2, 5),
    type: 'video',
    platform,
    url: videoUrl,
    videoUrl,
    audioUrl: rawItem.audioUrl || null,
    variants,
    streamType,
    isDash,
    hasAudio,
    audioPending,
    identitySource,
    identityId: rawItem.identityId || rawItem.assetId || null,
    postId: rawItem.postId || null,
    mediaId: rawItem.mediaId || null,
    canonicalMediaKey: canonicalKey || rawItem.canonicalMediaKey || null,
    selectionSnapshot: rawItem.selectionSnapshot || null,
    identityDiagnostics: rawItem.identityDiagnostics || null,
    resolvedConfidence: rawItem.resolvedConfidence || null,
    resolvedScore: Number.isFinite(rawItem.resolvedScore) ? rawItem.resolvedScore : null,
    resolvedAt: rawItem.resolvedAt || null,
    domElementToken: rawItem.selectionSnapshot?.element?.token || rawItem.domElementToken || null,
    identityEvidence: rawItem.selectionSnapshot?.identityEvidence || rawItem.identityEvidence || null,
    sourcePath,
    quality: rawItem.quality || null,
    duration: Number.isFinite(rawItem.duration) && rawItem.duration > 0 ? rawItem.duration : null,
    width: Number.isFinite(rawItem.width) ? rawItem.width : null,
    height: Number.isFinite(rawItem.height) ? rawItem.height : null,
    poster: rawItem.poster || null,
    dashUrl: rawItem.dashUrl || null,
    permalink: rawItem.permalink || null,
    requiresPageContext: Boolean(rawItem.requiresPageContext),
    expiresAt,
    collectedAt: Date.now(),
    source: rawItem.source || fallbackSource,
    pageUrl: rawItem.pageUrl || null,
    sourceTabId: sourceTabId != null ? sourceTabId : (rawItem.sourceTabId != null ? rawItem.sourceTabId : null),
    timestamp: Date.now(),
    collectionStatus: 'collected',
    downloadState: MCDownloadState.STATES.COLLECTED
  };
  if (rawItem.type === 'hls' || isHls) item.streamType = 'hls';
  if (rawItem.assetId) item.assetId = rawItem.assetId;
  if (rawItem.status) item.status = rawItem.status;
  if (rawItem.silent) item.silent = true;
  collectedImages.push(item);
  return item;
}

function notifyGalleryUpdated() {
  if (galleryTabId !== null) {
    chrome.tabs.get(galleryTabId, (tab) => {
      if (chrome.runtime.lastError || !tab) {
        galleryTabId = null;
        openGalleryTab();
      } else {
        chrome.tabs.sendMessage(galleryTabId, { action: 'updateGallery' });
      }
    });
  } else {
    openGalleryTab();
  }
}

// Notify an already-open gallery tab without opening a new tab (used for
// download-state transitions and lifecycle updates).
function sendGalleryUpdate() {
  if (galleryTabId === null) return;
  chrome.tabs.get(galleryTabId, (tab) => {
    if (chrome.runtime.lastError || !tab) {
      galleryTabId = null;
      return;
    }
    try {
      chrome.tabs.sendMessage(galleryTabId, { action: 'updateGallery' }, () => {
        void chrome.runtime.lastError;
      });
    } catch {}
  });
}

function persistAll() {
  chrome.storage.local.set({ collectedImages, downloadOperations, downloadDiagnostics });
}

// Update extension icon badge with current count
function updateBadge() {
  const count = collectedImages.length;
  chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
  chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
}

// ---- Download state management ----

function getItemById(id) {
  return collectedImages.find((item) => item && item.id === id) || null;
}

// Marks an item as queued for download (Downloading, pending gallery pickup).
function applyQueueItemDownload(item) {
  const check = MCDownloadState.canStartDownload(item);
  if (!check.allowed) {
    return { started: false, reason: check.reason, downloadState: MCDownloadState.getDownloadState(item) };
  }
  const at = Date.now();
  Object.assign(item, MCDownloadState.buildDownloadPatch(item.downloadState, MCDownloadState.STATES.DOWNLOADING, { at, requestedAt: at }));
  item.downloadPendingStart = true;
  delete item.downloadId;
  return { started: true, reason: null, downloadState: MCDownloadState.STATES.DOWNLOADING };
}

function queueItemDownload(item, opts = {}) {
  const result = applyQueueItemDownload(item);
  if (result.started) {
    persistAll();
    if (opts.notify === 'open') notifyGalleryUpdated();
    else sendGalleryUpdate();
  }
  return result;
}

function registerDownloadOperation(downloadId, itemIds, kind, filename) {
  const numericId = Number(downloadId);
  if (!Number.isFinite(numericId)) return false;
  const ids = [...new Set((Array.isArray(itemIds) ? itemIds : [itemIds]).filter((id) => id != null))];
  if (ids.length === 0) return false;
  const op = {
    downloadId: numericId,
    kind: kind || 'single',
    itemIds: ids,
    createdAt: Date.now()
  };
  if (filename) op.filename = filename;
  downloadOperations[String(numericId)] = op;
  return true;
}

const MAX_DOWNLOAD_DIAGNOSTICS = 100;

function recordDownloadDiagnostic(input) {
  if (!input || typeof input !== 'object') return null;
  const safeOptions = input.requestedOptions && typeof input.requestedOptions === 'object'
    ? {
        filename: input.requestedOptions.filename || null,
        conflictAction: input.requestedOptions.conflictAction || null,
        saveAs: input.requestedOptions.saveAs,
        url: input.requestedOptions.url || '[redacted]'
      }
    : null;
  const entry = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    at: Number.isFinite(input.at) ? input.at : Date.now(),
    updatedAt: Date.now(),
    downloadType: String(input.downloadType || 'download'),
    itemId: input.itemId || null,
    itemIds: Array.isArray(input.itemIds) ? input.itemIds.slice() : null,
    platform: input.platform || null,
    intendedFilename: input.intendedFilename || null,
    intendedCategory: input.intendedCategory || null,
    intendedFolder: input.intendedFolder || null,
    requestedOptions: safeOptions,
    returnedDownloadId: input.returnedDownloadId != null ? input.returnedDownloadId : null,
    downloadState: String(input.downloadState || 'unknown'),
    browserState: input.browserState || null,
    actualFilename: input.actualFilename || null,
    error: input.error ? String(input.error) : null
  };
  downloadDiagnostics.push(entry);
  if (downloadDiagnostics.length > MAX_DOWNLOAD_DIAGNOSTICS) {
    downloadDiagnostics = downloadDiagnostics.slice(-MAX_DOWNLOAD_DIAGNOSTICS);
  }
  persistAll();
  console.debug('[Media Collector] Download diagnostic', {
    type: entry.downloadType,
    intendedFilename: entry.intendedFilename,
    requestedOptions: entry.requestedOptions,
    returnedDownloadId: entry.returnedDownloadId,
    downloadState: entry.downloadState,
    actualFilename: entry.actualFilename,
    error: entry.error
  });
  return entry;
}

function findDiagnosticByDownloadId(downloadId) {
  const key = String(downloadId);
  for (let i = downloadDiagnostics.length - 1; i >= 0; i--) {
    const d = downloadDiagnostics[i];
    if (d && d.returnedDownloadId != null && String(d.returnedDownloadId) === key) return d;
  }
  return null;
}

function applyActualFilenameToDiagnosticItems(diag, actualFilename) {
  if (!diag || !actualFilename) return;
  const ids = Array.isArray(diag.itemIds) && diag.itemIds.length
    ? diag.itemIds
    : (diag.itemId ? [diag.itemId] : []);
  for (const id of ids) {
    const item = getItemById(id);
    if (item) item.downloadActualFilename = actualFilename;
  }
}

function updateDiagnosticForDownload(downloadId, patch) {
  const diag = findDiagnosticByDownloadId(downloadId);
  if (!diag) return null;
  if (patch.actualFilename !== undefined) {
    diag.actualFilename = patch.actualFilename || null;
    if (diag.actualFilename) applyActualFilenameToDiagnosticItems(diag, diag.actualFilename);
  }
  if (patch.browserState !== undefined) diag.browserState = patch.browserState || null;
  if (patch.downloadState !== undefined) diag.downloadState = patch.downloadState;
  if (patch.error !== undefined) diag.error = patch.error ? String(patch.error) : null;
  diag.updatedAt = Date.now();
  persistAll();
  return diag;
}

function applyActualDownloadInfo(downloadId, downloadItem) {
  if (!downloadItem) return;
  const browserState = downloadItem.state || null;
  let lifecycle = null;
  if (browserState === 'complete') lifecycle = 'downloaded';
  else if (browserState === 'interrupted') lifecycle = 'failed';
  else if (browserState === 'in_progress') lifecycle = 'in_progress';
  const existing = findDiagnosticByDownloadId(downloadId);
  // Do not downgrade a lifecycle-confirmed terminal diagnostic because a stale
  // search snapshot still says in_progress.
  if (lifecycle === 'in_progress' && existing &&
      (existing.downloadState === 'downloaded' || existing.downloadState === 'failed')) {
    lifecycle = undefined;
  }
  const patch = {
    actualFilename: downloadItem.filename || undefined,
    browserState: browserState || undefined,
    downloadState: lifecycle || undefined,
    error: downloadItem.error || undefined
  };
  updateDiagnosticForDownload(downloadId, patch);
}

function refreshDownloadDiagnostic(downloadId) {
  if (!chrome.downloads || typeof chrome.downloads.search !== 'function') return;
  try {
    chrome.downloads.search({ id: Number(downloadId) }, (results) => {
      if (chrome.runtime.lastError) return;
      const entry = Array.isArray(results) ? results[0] : null;
      if (!entry) {
        updateDiagnosticForDownload(downloadId, { actualFilename: null, browserState: 'missing' });
        return;
      }
      applyActualDownloadInfo(downloadId, entry);
    });
  } catch {}
}

function finalizeDownloadOperation(downloadId, outcome) {
  const result = MCDownloadState.finalizeDownloadOperation(collectedImages, downloadOperations, downloadId, outcome);
  if (!result) {
    updateDiagnosticForDownload(downloadId, {
      downloadState: outcome && outcome.state === 'complete' ? 'downloaded' : 'failed',
      error: outcome && outcome.error ? outcome.error : null
    });
    return false;
  }
  downloadOperations = result.operations;
  for (const [itemId, patch] of Object.entries(result.patches)) {
    const item = getItemById(itemId);
    if (item) Object.assign(item, patch);
  }
  updateDiagnosticForDownload(downloadId, {
    downloadState: outcome && outcome.state === 'complete' ? 'downloaded' : 'failed',
    error: outcome && outcome.error ? outcome.error : null
  });
  persistAll();
  sendGalleryUpdate();
  return true;
}

function reconcileSingleOperation(downloadId) {
  if (!chrome.downloads || typeof chrome.downloads.search !== 'function') return;
  try {
    chrome.downloads.search({ id: Number(downloadId) }, (results) => {
      if (chrome.runtime.lastError) return;
      const entry = Array.isArray(results) ? results[0] : null;
      if (!entry) {
        updateDiagnosticForDownload(downloadId, { actualFilename: null, browserState: 'missing' });
        finalizeDownloadOperation(downloadId, { state: 'interrupted', error: 'download_record_missing', at: Date.now() });
      } else {
        applyActualDownloadInfo(downloadId, entry);
        if (entry.state === 'complete') {
          finalizeDownloadOperation(downloadId, { state: 'complete', at: Date.now() });
        } else if (entry.state === 'interrupted') {
          finalizeDownloadOperation(downloadId, { state: 'interrupted', error: entry.error || 'interrupted', at: Date.now() });
        }
      }
    });
  } catch {}
}

function reconcileDownloadOperations() {
  Object.keys(downloadOperations || {}).forEach((key) => {
    const op = downloadOperations[key];
    if (op && op.downloadId != null) reconcileSingleOperation(op.downloadId);
  });
}

function markOrphanedDownloadingItems(error) {
  let changed = false;
  for (const item of collectedImages) {
    if (!item || MCDownloadState.getDownloadState(item) !== MCDownloadState.STATES.DOWNLOADING) continue;
    if (item.downloadId != null && downloadOperations[String(item.downloadId)]) continue;
    Object.assign(item, MCDownloadState.buildDownloadPatch(item.downloadState, MCDownloadState.STATES.FAILED, {
      at: Date.now(),
      error: error || 'interrupted'
    }));
    delete item.downloadId;
    changed = true;
  }
  if (changed) {
    persistAll();
    sendGalleryUpdate();
  }
  return changed;
}

let resolveStateReady;
const stateReady = new Promise((resolve) => { resolveStateReady = resolve; });

// Restore collected media + download operations on SW wake / browser restart.
chrome.storage.local.get(['collectedImages', 'downloadOperations', 'downloadDiagnostics'], (result) => {
  let needsPersist = false;
  const rawImages = Array.isArray(result && result.collectedImages) ? result.collectedImages : [];
  downloadOperations = (result && result.downloadOperations && typeof result.downloadOperations === 'object')
    ? result.downloadOperations
    : {};
  downloadDiagnostics = Array.isArray(result && result.downloadDiagnostics)
    ? result.downloadDiagnostics
    : [];

  collectedImages = rawImages.map((original) => {
    if (!original || typeof original !== 'object') return original;
    let img = original;

    // Add/normalize download state for items collected by older versions.
    if (!Object.prototype.hasOwnProperty.call(img, 'downloadState') || img.collectionStatus !== 'collected') {
      needsPersist = true;
    }
    img = MCDownloadState.normalizeItem(img);

    // Repair broken relative URLs in stored images
    if (typeof img.url === 'string' && !img.url.startsWith('http') && !img.url.startsWith('data:') && !img.url.startsWith('blob:')) {
      try {
        let baseUrl;
        if (img.source && (img.source.startsWith('http://') || img.source.startsWith('https://'))) {
          baseUrl = img.source;
        } else if (img.source && img.source.includes('.')) {
          baseUrl = 'https://' + img.source;
        }
        if (baseUrl) {
          img.url = new URL(img.url, baseUrl).href;
          needsPersist = true;
        }
      } catch {}
    }
    return img;
  });

  if (needsPersist) {
    chrome.storage.local.set({ collectedImages, downloadOperations, downloadDiagnostics });
  }
  updateBadge();
  reconcileDownloadOperations();
  resolveStateReady();
});

// Chrome Downloads API lifecycle confirmation. A requested download is not
// considered Downloaded until the browser reports delta.state = 'complete'.
if (chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener((delta) => {
    if (!delta || delta.id == null) return;
    if (delta.filename && delta.filename.current) {
      updateDiagnosticForDownload(delta.id, { actualFilename: delta.filename.current });
    }
    if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
      const error = delta.error && delta.error.current
        ? delta.error.current
        : (delta.state.current === 'interrupted' ? 'interrupted' : null);
      finalizeDownloadOperation(delta.id, {
        state: delta.state.current,
        error,
        at: Date.now()
      });
      refreshDownloadDiagnostic(delta.id);
    } else if (delta.error && delta.error.current) {
      reconcileSingleOperation(delta.id);
    }
  });
}

if (chrome.downloads && chrome.downloads.onCreated) {
  chrome.downloads.onCreated.addListener((downloadItem) => {
    if (!downloadItem || downloadItem.id == null) return;
    applyActualDownloadInfo(downloadItem.id, downloadItem);
  });
}

if (chrome.runtime && chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    stateReady.then(() => {
      reconcileDownloadOperations();
      markOrphanedDownloadingItems('browser_restarted');
    });
  });
}

// Context menu setup
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "collectImage",
    title: "Collect Image",
    contexts: ["image"]
  });
  chrome.contextMenus.create({
    id: "collectVideo",
    title: "Collect Video",
    contexts: ["video"]
  });
  stateReady.then(() => {
    reconcileDownloadOperations();
    markOrphanedDownloadingItems('extension_reloaded');
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "collectImage" && info.srcUrl) {
    // Message content script to run Max Quality Engine
    chrome.tabs.sendMessage(tab.id, {
      action: "findAndCollectImage",
      srcUrl: info.srcUrl
    }).catch(() => {
      // No content script, fall back to raw srcUrl
      addImageToCollection(info.srcUrl, tab.url ? new URL(tab.url).hostname : 'unknown');
    });
  }

  if (info.menuItemId === "collectVideo") {
    chrome.tabs.sendMessage(tab.id, {
      action: "findAndCollectVideo",
      srcUrl: info.srcUrl || ""
    }).catch(() => {
      if (info.srcUrl && !info.srcUrl.startsWith("blob:")) {
        const added = addCollectedVideoItem({
          url: info.srcUrl,
          variants: [{ url: info.srcUrl, label: 'Source' }],
          platform: inferPlatformFromItem({ source: tab.url ? new URL(tab.url).hostname : 'unknown', pageUrl: tab.url }),
          sourcePath: 'extractor',
          identitySource: 'url',
          streamType: 'progressive',
          hasAudio: true,
          source: tab.url ? new URL(tab.url).hostname : 'unknown',
          pageUrl: tab.url || null
        }, tab.url ? new URL(tab.url).hostname : 'unknown', tab.id != null ? tab.id : null);
        if (added) {
          chrome.storage.local.set({ collectedImages });
          updateBadge();
          notifyGalleryUpdated();
        }
      }
    });
  }
});

function handleMessage(message, sender, sendResponse) {
  if (sender && sender.tab && typeof sender.tab.url === 'string' && sender.tab.url.includes('gallery.html')) {
    galleryTabId = sender.tab.id;
  }

  if (message.action === 'galleryReady') {
    if (sender && sender.tab) galleryTabId = sender.tab.id;
    sendResponse({ success: true, images: collectedImages });
    return true;
  }

  if (message.action === 'recordDownloadDiagnostic') {
    const entry = recordDownloadDiagnostic(message.diagnostic || message);
    if (entry && entry.returnedDownloadId != null) refreshDownloadDiagnostic(entry.returnedDownloadId);
    sendResponse({ success: Boolean(entry), id: entry ? entry.id : null });
    return true;
  }

  if (message.action === 'getDownloadDiagnostics') {
    sendResponse({ success: true, diagnostics: downloadDiagnostics });
    return true;
  }

  if (message.action === 'beginItemDownload') {
    const item = getItemById(message.id);
    if (!item) {
      sendResponse({ success: false, started: false, reason: 'item_not_found' });
      return true;
    }
    const result = applyQueueItemDownload(item);
    if (!result.started) {
      sendResponse({ success: true, started: false, reason: result.reason, downloadState: result.downloadState, itemId: item.id });
      return true;
    }
    persistAll();
    sendGalleryUpdate();
    sendResponse({ success: true, started: true, reason: null, downloadState: MCDownloadState.STATES.DOWNLOADING, itemId: item.id });
    return true;
  }

  if (message.action === 'claimPendingDownload') {
    const item = getItemById(message.id);
    if (!item || MCDownloadState.getDownloadState(item) !== MCDownloadState.STATES.DOWNLOADING ||
        !item.downloadPendingStart || item.downloadId != null) {
      sendResponse({
        success: false,
        claimed: false,
        reason: item ? 'not_pending' : 'item_not_found',
        downloadState: item ? MCDownloadState.getDownloadState(item) : null
      });
      return true;
    }
    item.downloadPendingStart = false;
    persistAll();
    sendResponse({ success: true, claimed: true, item });
    return true;
  }

  if (message.action === 'registerDownload') {
    const itemIds = Array.isArray(message.itemIds) ? message.itemIds : [message.itemId];
    const validIds = itemIds.filter((id) => getItemById(id));
    if (validIds.length === 0) {
      sendResponse({ success: false, reason: 'item_not_found' });
      return true;
    }
    const downloadId = Number(message.downloadId);
    if (!Number.isFinite(downloadId)) {
      sendResponse({ success: false, reason: 'invalid_download_id' });
      return true;
    }
    for (const id of validIds) {
      const item = getItemById(id);
      Object.assign(item, MCDownloadState.buildDownloadPatch(item.downloadState, MCDownloadState.STATES.DOWNLOADING, {
        downloadId,
        at: Date.now()
      }));
      item.downloadPendingStart = false;
      item.downloadId = downloadId;
      if (message.filename) item.downloadFilename = message.filename;
      if (message.relativePath) item.downloadRelativePath = message.relativePath;
    }
    registerDownloadOperation(downloadId, validIds, message.kind || 'single', message.relativePath || message.filename || null);
    persistAll();
    updateBadge();
    sendGalleryUpdate();
    reconcileSingleOperation(downloadId);
    refreshDownloadDiagnostic(downloadId);
    sendResponse({ success: true, downloadId });
    return true;
  }

  if (message.action === 'registerZipDownload') {
    const includedIds = [...new Set((Array.isArray(message.itemIds) ? message.itemIds : []).filter((id) => getItemById(id)))];
    const failedIds = [...new Set((Array.isArray(message.failedItemIds) ? message.failedItemIds : []).filter((id) => getItemById(id) && !includedIds.includes(id)))];
    const downloadId = Number(message.downloadId);
    if (!Number.isFinite(downloadId) || includedIds.length === 0) {
      sendResponse({ success: false, reason: 'invalid_zip_registration' });
      return true;
    }
    for (const id of includedIds) {
      const item = getItemById(id);
      Object.assign(item, MCDownloadState.buildDownloadPatch(item.downloadState, MCDownloadState.STATES.DOWNLOADING, {
        downloadId,
        at: Date.now()
      }));
      item.downloadPendingStart = false;
      item.downloadId = downloadId;
      if (message.filename) item.downloadFilename = message.filename;
      if (message.relativePath) item.downloadRelativePath = message.relativePath;
    }
    for (const id of failedIds) {
      const item = getItemById(id);
      if (MCDownloadState.getDownloadState(item) === MCDownloadState.STATES.DOWNLOADING) continue;
      Object.assign(item, MCDownloadState.buildDownloadPatch(item.downloadState, MCDownloadState.STATES.FAILED, {
        at: Date.now(),
        error: message.failedError || 'zip_item_preparation_failed'
      }));
    }
    registerDownloadOperation(downloadId, includedIds, 'zip', message.relativePath || message.filename || null);
    persistAll();
    sendGalleryUpdate();
    reconcileSingleOperation(downloadId);
    refreshDownloadDiagnostic(downloadId);
    sendResponse({ success: true, downloadId, included: includedIds.length, failed: failedIds.length });
    return true;
  }

  if (message.action === 'markDownloadFailed') {
    const item = getItemById(message.itemId || message.id);
    if (!item) {
      sendResponse({ success: false, reason: 'item_not_found' });
      return true;
    }
    if (MCDownloadState.getDownloadState(item) !== MCDownloadState.STATES.DOWNLOADED) {
      Object.assign(item, MCDownloadState.buildDownloadPatch(item.downloadState, MCDownloadState.STATES.FAILED, {
        at: Date.now(),
        error: message.error || 'download_failed'
      }));
      delete item.downloadId;
      persistAll();
      sendGalleryUpdate();
    }
    sendResponse({ success: true, downloadState: MCDownloadState.getDownloadState(item) });
    return true;
  }

  if (message.action === 'addImage') {
    if (message.type === 'video') {
      const addedItem = addCollectedVideoItem(message, message.source, sender.tab?.id != null ? sender.tab.id : null);
      if (!addedItem) {
        const existing = findCollectedVideoDuplicate(message);
        if (message.autoDownload && existing) {
          const download = queueItemDownload(existing, { notify: 'open' });
          sendResponse({
            success: true,
            duplicate: true,
            itemId: existing.id,
            downloadState: MCDownloadState.getDownloadState(existing),
            download
          });
          return true;
        }
        sendResponse({
          success: false,
          duplicate: true,
          itemId: existing ? existing.id : null,
          downloadState: existing ? MCDownloadState.getDownloadState(existing) : null,
          download: message.autoDownload ? { started: false, reason: 'item_not_found' } : undefined
        });
        return true;
      }

      let download = null;
      if (message.autoDownload) {
        download = applyQueueItemDownload(addedItem);
      }
      persistAll();
      updateBadge();
      notifyGalleryUpdated();
      sendResponse({
        success: true,
        duplicate: false,
        itemId: addedItem.id,
        downloadState: MCDownloadState.getDownloadState(addedItem),
        download
      });
      return true;
    }

    // FEATURE 2: Check duplicate by URL (even if different variant selected before)
    const existingImage = collectedImages.find(img => {
      // Check main URL
      if (img.url === message.url) return true;
      // Check all variants if present
      if (img.variants && message.variants) {
        return img.variants.some(v1 =>
          message.variants.some(v2 => v1.url === v2.url)
        );
      }
      return false;
    });

    if (existingImage) {
      sendResponse({ success: false, duplicate: true, itemId: existingImage.id, downloadState: MCDownloadState.getDownloadState(existingImage) });
      return true;
    }

    const item = {
      id: Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      type: message.type === 'video' ? 'video' : 'image',
      url: message.url,
      variants: message.variants || [{ url: message.url, label: "Source" }],
      source: message.source || 'unknown',
      timestamp: Date.now(),
      collectedAt: Date.now(),
      collectionStatus: 'collected',
      downloadState: MCDownloadState.STATES.COLLECTED
    };

    if (item.type === 'video') {
      if (message.poster) item.poster = message.poster;
      if (Number.isFinite(message.duration)) item.duration = message.duration;
      if (Number.isFinite(message.width)) item.width = message.width;
      if (Number.isFinite(message.height)) item.height = message.height;
    } else {
      for (const key of ['platform', 'postId', 'postUrl', 'slideIndex', 'slideCount', 'pageUrl', 'mediaType', 'alt']) {
        if (message[key] != null) item[key] = message[key];
      }
      if (Number.isFinite(message.width)) item.width = message.width;
      if (Number.isFinite(message.height)) item.height = message.height;
    }

    collectedImages.push(item);

    let imageDownload = null;
    if (message.autoDownload) imageDownload = applyQueueItemDownload(item);
    persistAll();
    updateBadge();
    notifyGalleryUpdated();

    sendResponse({
      success: true,
      duplicate: false,
      itemId: item.id,
      downloadState: MCDownloadState.getDownloadState(item),
      download: imageDownload
    });
    return true;
  }

  if (message.action === 'getImages') {
    sendResponse({ images: collectedImages });
    return true;
  }

  // FEATURE 2: Update selected quality/variant (including stream metadata for DASH/HLS variants)
  if (message.action === 'updateImageQuality') {
    const img = collectedImages.find(i => i.id === message.id);
    if (img) {
      img.url = message.url;
      if (message.videoUrl) img.videoUrl = message.videoUrl;
      const passthrough = ['audioUrl', 'streamType', 'isDash', 'hasAudio', 'audioPending', 'quality', 'dashUrl', 'requiresPageContext', 'permalink', 'expiresAt'];
      for (const key of passthrough) {
        if (Object.prototype.hasOwnProperty.call(message, key)) img[key] = message[key];
      }
      chrome.storage.local.set({ collectedImages });
      sendResponse({ success: true });
    } else {
      sendResponse({ success: false });
    }
    return true;
  }

  if (message.action === 'updateItemMetadata') {
    const img = collectedImages.find(i => i.id === message.id);
    if (img) {
      // Never allow enrichment to silently replace the pinned identity of a collected item.
      const immutableIdentityFields = ['identityId', 'postId', 'mediaId', 'assetId', 'canonicalMediaKey', 'identityKey'];
      for (const field of immutableIdentityFields) {
        if (!Object.prototype.hasOwnProperty.call(message, field)) continue;
        const incoming = message[field];
        const existing = img[field];
        if (incoming != null && existing != null && String(incoming) !== String(existing)) {
          console.warn('[Media Collector] Refusing metadata update that changes immutable media identity', {
            itemId: img.id,
            field,
            reason: 'identity_conflict'
          });
          sendResponse({
            success: false,
            conflict: true,
            reason: `Refusing to change immutable identity field ${field} from ${existing} to ${incoming}`
          });
          return true;
        }
      }
      const fields = [
        'url', 'videoUrl', 'audioUrl', 'variants', 'streamType', 'isDash', 'hasAudio', 'audioPending',
        'quality', 'dashUrl', 'requiresPageContext', 'permalink', 'expiresAt',
        'width', 'height', 'duration', 'poster', 'identitySource', 'identityId', 'assetId', 'status',
        'mediaId', 'postId', 'canonicalMediaKey'
      ];
      for (const key of fields) {
        if (Object.prototype.hasOwnProperty.call(message, key)) img[key] = message[key];
      }
      chrome.storage.local.set({ collectedImages });
      updateBadge();
      sendResponse({ success: true });
    } else {
      sendResponse({ success: false });
    }
    return true;
  }

  if (message.action === 'resolveFreshItem') {
    const item = message.item || {};
    const tabId = item.sourceTabId != null ? item.sourceTabId : message.tabId;
    if (tabId == null) {
      sendResponse({ success: false, reason: 'no source tab available for re-resolution' });
      return true;
    }
    chrome.tabs.sendMessage(tabId, {
      action: 'resolvePostMedia',
      item,
      fingerprint: message.fingerprint || null
    }, (res) => {
      if (chrome.runtime.lastError || !res) {
        sendResponse({ success: false, reason: chrome.runtime.lastError?.message || 'source tab did not respond' });
      } else {
        sendResponse(res);
      }
    });
    return true;
  }

  if (message.action === 'pageFetchResource') {
    const tabId = message.tabId;
    if (tabId == null) {
      sendResponse({ ok: false, error: 'no source tab available for page-context fetch' });
      return true;
    }
    chrome.tabs.sendMessage(tabId, {
      action: 'pageFetchResource',
      url: message.url,
      headers: message.headers || {},
      timeoutMs: message.timeoutMs
    }, (res) => {
      if (chrome.runtime.lastError || !res) {
        sendResponse({
          ok: false,
          error: chrome.runtime.lastError?.message || 'no page-context fetch response'
        });
      } else {
        sendResponse(res);
      }
    });
    return true;
  }

  // Feature 2: findAndCollectImage from context menu
  if (message.action === 'findAndCollectImage') {
    sendResponse({ received: true });
    return true;
  }

  if (message.action === 'deleteImage') {
    collectedImages = collectedImages.filter(img => img.id !== message.id);
    const nextOps = {};
    for (const [key, op] of Object.entries(downloadOperations || {})) {
      const remaining = (op && Array.isArray(op.itemIds) ? op.itemIds : []).filter((id) => id !== message.id);
      if (remaining.length > 0) nextOps[key] = Object.assign({}, op, { itemIds: remaining });
    }
    downloadOperations = nextOps;
    persistAll();
    updateBadge();
    sendResponse({ success: true });
    return true;
  }

  if (message.action === 'clearImages') {
    collectedImages = [];
    downloadOperations = {};
    persistAll();
    updateBadge();
    sendResponse({ success: true });
    return true;
  }

  // Update poster thumbnail cache on stored video item
  if (message.action === 'updateImagePoster') {
    const img = collectedImages.find((i) => i.id === message.id);
    if (img && message.poster) {
      img.poster = message.poster;
      chrome.storage.local.set({ collectedImages });
      sendResponse({ success: true });
    } else {
      sendResponse({ success: false });
    }
    return true;
  }

  // ---- PHASE 2: Detected Media Messages ----
  if (message.action === 'getDetectedMedia') {
    const tabId = message.tabId != null ? message.tabId : sender.tab?.id;
    const fp = message.fingerprint || (tabId != null ? tabFingerprintMap.get(tabId) : null);
    if (tabId != null && message.fingerprint) {
      tabFingerprintMap.set(tabId, message.fingerprint);
      persistSessionState();
    }
    const items = tabId != null ? getPairedDetectedItems(tabId, fp) : [];
    const debugRequests = tabId != null ? (debugRequestsByTab.get(tabId) || []) : [];
    const scoreDebug = items.map((i) => ({
      assetId: i.assetId,
      score: i.matchScore,
      reason: i.matchReason,
      onScreen: Boolean(i.onScreen),
      isAd: Boolean(i.isAd),
      variants: i.variants ? i.variants.length : 1
    }));
    sendResponse({ items, debugRequests, scoreDebug, detectedCount: items.length, debugCount: debugRequests.length });
    return true;
  }

  if (message.action === 'hasDetectedMedia') {
    const tabId = sender.tab?.id;
    const items = tabId != null ? getPairedDetectedItems(tabId) : [];
    const nonAd = items.filter((i) => !i.isAd);
    sendResponse({ count: nonAd.length, latest: nonAd[0] || null });
    return true;
  }

  if (message.action === 'getMediaCandidates') {
    const tabId = message.tabId != null ? message.tabId : sender.tab?.id;
    if (tabId == null) {
      sendResponse({ candidates: [] });
      return true;
    }
    const currentPageUrl = sender.tab?.url || tabPageUrlMap.get(tabId) || null;
    const items = getPairedDetectedItems(tabId, null, { limit: 80 });
    const candidates = items.map((item) => ({
      ...item,
      platform: item.platform || inferPlatformFromItem({ ...item, pageUrl: item.pageUrl || currentPageUrl }),
      candidateSource: 'network',
      sourcePath: 'sniffer',
      identitySource: item.identitySource || 'sniffer-fallback'
    }));
    sendResponse({ candidates, tabId, pageUrl: currentPageUrl });
    return true;
  }

  if (message.action === 'collectLatestDetected') {
    const tabId = sender.tab?.id;
    const fp = message.fingerprint || null;
    if (tabId != null && fp) {
      tabFingerprintMap.set(tabId, fp);
      persistSessionState();
    }
    const items = tabId != null ? getPairedDetectedItems(tabId, fp, { limit: 80 }) : [];
    const pageUrl = fp?.pageUrl || sender.tab?.url || (tabId != null ? tabPageUrlMap.get(tabId) : null) || null;
    const platform = inferPlatformFromItem({ pageUrl });
    const snapshot = {
      platform: platform === 'unknown' ? null : platform,
      pageUrl,
      capturedAt: Date.now(),
      element: {
        duration: fp?.duration || null,
        videoWidth: fp?.videoWidth || 0,
        videoHeight: fp?.videoHeight || 0,
        paused: fp?.paused,
        playing: Boolean(fp?.playing),
        muted: fp?.muted,
        visibility: Number.isFinite(fp?.visibility) ? fp.visibility : 0,
        videoCountOnPage: Number.isFinite(fp?.videoCountOnPage) ? fp.videoCountOnPage : null,
        firstSeenAt: fp?.firstSeenAt || fp?.visibleSince || null,
        lastActivityAt: fp?.lastActivityAt || null
      },
      container: {},
      identityEvidence: [],
      pageContext: { url: pageUrl, videoCount: Number.isFinite(fp?.videoCountOnPage) ? fp.videoCountOnPage : null }
    };
    const resolution = MCResolver.resolve({
      platform: snapshot.platform,
      snapshot,
      extractorCandidates: [],
      networkCandidates: items.map((item) => ({
        ...item,
        platform: item.platform || inferPlatformFromItem({ ...item, pageUrl: item.pageUrl || pageUrl }),
        candidateSource: 'network'
      })),
      directCandidates: []
    });
    if (resolution.status !== MCResolver.STATUS.RESOLVED || !resolution.selected) {
      console.warn('[Media Collector] collectLatestDetected refused automatic selection', {
        status: resolution.status,
        confidence: resolution.confidence,
        reason: resolution.diagnostics.selectedReason,
        candidatesEvaluated: resolution.diagnostics.candidatesEvaluated
      });
      sendResponse({
        success: false,
        status: resolution.status,
        conflict: resolution.status === MCResolver.STATUS.CONFLICT,
        reason: resolution.diagnostics.selectedReason,
        diagnostics: resolution.diagnostics
      });
      return true;
    }
    const selected = resolution.selected;
    const safeSnapshot = MCResolver.buildSelectionSnapshot({ snapshot, result: resolution });
    const enriched = {
      ...selected,
      platform: selected.platform || platform,
      poster: selected.poster || fp?.poster || null,
      duration: selected.duration || (Number.isFinite(fp?.duration) && fp.duration > 0 ? fp.duration : null),
      width: selected.width || fp?.videoWidth || null,
      height: selected.height || fp?.videoHeight || null,
      pageUrl: selected.pageUrl || pageUrl,
      sourcePath: 'sniffer',
      identitySource: selected.identitySource || 'sniffer-fallback',
      sourceTabId: sender.tab?.id != null ? sender.tab.id : null,
      selectionSnapshot: safeSnapshot,
      identityDiagnostics: resolution.diagnostics,
      resolvedConfidence: resolution.confidence,
      resolvedScore: resolution.score,
      resolvedAt: Date.now()
    };
    console.warn('[Media Collector] Collecting via visible sniffer-fallback', {
      tabId: sender.tab?.id,
      selectedKey: selected.canonicalMediaKey,
      confidence: resolution.confidence,
      score: resolution.score,
      pageUrl,
      reason: resolution.diagnostics.selectedReason
    });
    const added = addCollectedVideoItem(enriched, sender.tab?.url ? new URL(sender.tab.url).hostname : 'unknown', sender.tab?.id != null ? sender.tab.id : null);
    if (added) {
      chrome.storage.local.set({ collectedImages });
      updateBadge();
      notifyGalleryUpdated();
    }
    sendResponse({
      success: true,
      duplicate: !added,
      ambiguous: false,
      assetId: selected.assetId,
      score: resolution.score,
      reason: resolution.diagnostics.selectedReason,
      diagnostics: resolution.diagnostics
    });
    return true;
  }

  if (message.action === 'collectDetectedMedia') {
    const rawItems = Array.isArray(message.items) ? message.items : (message.item ? [message.item] : []);
    // When collecting all, skip ads
    const items = Array.isArray(message.items) ? rawItems.filter((i) => !i.isAd) : rawItems;
    let addedCount = 0;
    let dupCount = 0;
    for (const raw of items) {
      const enriched = {
        ...raw,
        platform: raw.platform || inferPlatformFromItem({ ...raw, pageUrl: raw.pageUrl || sender.tab?.url }),
        sourcePath: raw.sourcePath || 'sniffer',
        identitySource: raw.identitySource || 'sniffer-fallback',
        sourceTabId: sender.tab?.id != null ? sender.tab.id : raw.sourceTabId
      };
      if (enriched.sourcePath === 'sniffer') {
        console.warn('[Media Collector] Collecting detected media via visible sniffer-fallback', {
          tabId: sender.tab?.id,
          assetId: enriched.assetId,
          url: enriched.url
        });
      }
      if (addCollectedVideoItem(enriched, sender.tab?.url ? new URL(sender.tab.url).hostname : 'unknown', sender.tab?.id != null ? sender.tab.id : null)) addedCount++;
      else dupCount++;
    }
    if (addedCount > 0) {
      chrome.storage.local.set({ collectedImages });
      updateBadge();
      notifyGalleryUpdated();
    }
    sendResponse({ success: true, added: addedCount, duplicate: dupCount });
    return true;
  }

  if (message.action === 'openGallery') {
    if (galleryTabId !== null) {
      chrome.tabs.get(galleryTabId, (tab) => {
        if (chrome.runtime.lastError || !tab) {
          openGalleryTab();
        } else {
          chrome.tabs.update(galleryTabId, { active: true });
          chrome.windows.update(tab.windowId, { focused: true });
        }
      });
    } else {
      openGalleryTab();
    }
    sendResponse({ success: true });
    return true;
  }

  return true;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  let responded = false;
  const safeRespond = (response) => {
    if (responded) return;
    responded = true;
    try { sendResponse(response); } catch {}
  };
  stateReady.then(() => {
    Promise.resolve(handleMessage(message, sender, safeRespond)).catch((err) => {
      console.error('[Media Collector] Background message handler failed:', err);
      safeRespond({ success: false, reason: String(err && err.message ? err.message : err) });
    });
  }).catch((err) => {
    console.error('[Media Collector] Background state initialization failed:', err);
    safeRespond({ success: false, reason: 'background state unavailable' });
  });
  return true;
});

function openGalleryTab() {
  chrome.tabs.create({
    url: chrome.runtime.getURL('gallery.html'),
    active: false
  }, (tab) => {
    galleryTabId = tab.id;
  });
}

// Feature 3: Keyboard shortcut handler
chrome.commands.onCommand.addListener((command) => {
  if (command === "open-gallery") {
    if (galleryTabId !== null) {
      // Focus existing tab
      chrome.tabs.get(galleryTabId, (tab) => {
        if (chrome.runtime.lastError || !tab) {
          openGalleryTab();
        } else {
          chrome.tabs.update(galleryTabId, { active: true });
          chrome.windows.update(tab.windowId, { focused: true });
        }
      });
    } else {
      openGalleryTab();
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  detectedMediaByTab.delete(tabId);
  debugRequestsByTab.delete(tabId);
  tabPageUrlMap.delete(tabId);
  tabFingerprintMap.delete(tabId);
  persistSessionState();
  if (tabId === galleryTabId) {
    galleryTabId = null;
  }
});