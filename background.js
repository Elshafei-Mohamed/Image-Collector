importScripts('lib/media-utils.js', 'lib/media-identity-resolver.js');
const MCUtils = self.MediaCollectorUtils;
const MCResolver = self.MediaCollectorIdentityResolver;

let galleryTabId = null;
let collectedImages = [];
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

function addCollectedVideoItem(rawItem, fallbackSource = 'unknown', sourceTabId = null) {
  const videoUrl = rawItem.videoUrl || rawItem.url;
  if (!videoUrl) return false;
  const canonicalKey = rawItem.canonicalMediaKey || rawItem.identityKey ||
    (MCResolver && typeof MCResolver.stableIdentityKey === 'function' ? MCResolver.stableIdentityKey(rawItem) : null);
  const isDuplicate = collectedImages.some((img) => {
    if (img.url === videoUrl) return true;
    if (img.videoUrl && img.videoUrl === videoUrl) return true;
    if (rawItem.assetId && img.assetId && img.assetId === rawItem.assetId && img.platform === (rawItem.platform || img.platform)) return true;
    if (canonicalKey && img.canonicalMediaKey && img.canonicalMediaKey === canonicalKey) return true;
    if (img.type === 'video' && rawItem.type === 'video' && MCResolver &&
      (img.canonicalMediaKey || rawItem.canonicalMediaKey || img.mediaId || rawItem.mediaId)) {
      try { if (MCResolver.isSameMediaIdentity(img, rawItem)) return true; } catch {}
    }
    return false;
  });
  if (isDuplicate) return false;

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
    timestamp: Date.now()
  };
  if (rawItem.type === 'hls' || isHls) item.streamType = 'hls';
  if (rawItem.assetId) item.assetId = rawItem.assetId;
  if (rawItem.status) item.status = rawItem.status;
  if (rawItem.silent) item.silent = true;
  collectedImages.push(item);
  return true;
}

function notifyGalleryUpdated() {
  if (galleryTabId !== null) {
    chrome.tabs.get(galleryTabId, (tab) => {
      if (chrome.runtime.lastError || !tab) {
        openGalleryTab();
      } else {
        chrome.tabs.sendMessage(galleryTabId, { action: 'updateGallery' });
      }
    });
  } else {
    openGalleryTab();
  }
}

// Update extension icon badge with current count
function updateBadge() {
  const count = collectedImages.length;
  chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
  chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
}

// استرجاع الصور المحفوظة عند بداية التشغيل
chrome.storage.local.get(['collectedImages'], (result) => {
  if (result.collectedImages) {
    collectedImages = result.collectedImages;
    
    // Repair broken relative URLs in stored images
    let needsRepair = false;
    collectedImages = collectedImages.map(img => {
      // If URL doesn't start with http/data/blob and we have source info, repair it
      if (!img.url.startsWith('http') && !img.url.startsWith('data:') && !img.url.startsWith('blob:')) {
        needsRepair = true;
        
        try {
          let baseUrl;
          
          // If source looks like a full URL, use it as base
          if (img.source && (img.source.startsWith('http://') || img.source.startsWith('https://'))) {
            baseUrl = img.source;
          }
          // If source is just a domain, construct https:// URL
          else if (img.source && img.source.includes('.')) {
            baseUrl = 'https://' + img.source;
          }
          else {
            // Can't repair without valid source
            return img;
          }
          
          // Resolve the relative URL
          const repairedUrl = new URL(img.url, baseUrl).href;
          return { ...img, url: repairedUrl };
        } catch {
          // If repair fails, keep original
          return img;
        }
      }
      
      return img;
    });
    
    // Save repaired URLs back to storage
    if (needsRepair) {
      chrome.storage.local.set({ collectedImages });
    }
  }
  updateBadge();
});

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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

  if (message.action === 'addImage') {
    if (message.type === 'video') {
      const added = addCollectedVideoItem(message, message.source, sender.tab?.id != null ? sender.tab.id : null);
      if (!added) {
        sendResponse({ success: false, duplicate: true });
        return true;
      }
      chrome.storage.local.set({ collectedImages });
      updateBadge();
      if (galleryTabId !== null) {
        chrome.tabs.get(galleryTabId, (tab) => {
          if (chrome.runtime.lastError || !tab) openGalleryTab();
          else chrome.tabs.sendMessage(galleryTabId, { action: 'updateGallery' });
        });
      } else {
        openGalleryTab();
      }
      sendResponse({ success: true, duplicate: false });
      return true;
    }

    // FEATURE 2: Check duplicate by URL (even if different variant selected before)
    const isDuplicate = collectedImages.some(img => {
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
    
    if (isDuplicate) {
      sendResponse({ success: false, duplicate: true });
      return true;
    }

    const item = {
      id: Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      type: message.type === 'video' ? 'video' : 'image',
      url: message.url,
      variants: message.variants || [{ url: message.url, label: "Source" }],
      source: message.source || 'unknown',
      timestamp: Date.now()
    };

    if (item.type === 'video') {
      if (message.poster) item.poster = message.poster;
      if (Number.isFinite(message.duration)) item.duration = message.duration;
      if (Number.isFinite(message.width)) item.width = message.width;
      if (Number.isFinite(message.height)) item.height = message.height;
    }

    collectedImages.push(item);

    chrome.storage.local.set({ collectedImages });
    updateBadge();

    if (galleryTabId !== null) {
      chrome.tabs.get(galleryTabId, (tab) => {
        if (chrome.runtime.lastError || !tab) {
          openGalleryTab();
        } else {
          chrome.tabs.sendMessage(galleryTabId, { action: 'updateGallery' });
        }
      });
    } else {
      openGalleryTab();
    }

    sendResponse({ success: true, duplicate: false });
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
    chrome.storage.local.set({ collectedImages });
    updateBadge();
    sendResponse({ success: true });
    return true;
  }

  if (message.action === 'clearImages') {
    collectedImages = [];
    chrome.storage.local.set({ collectedImages: [] });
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