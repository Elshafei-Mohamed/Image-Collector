// ============================================
// Media Collector — Multi-Signal Media Identity Resolver (core, platform-agnostic)
// Pure module; usable in browser (global MediaCollectorIdentityResolver) and Node (module.exports).
//
// Design goals:
// - Never select a candidate from a single signal (ID, visibility, recency, URL, etc.).
// - Aggregate independent evidence groups, detect contradictions, refuse when ambiguous.
// - Preserve an immutable selection snapshot created at Collect time.
// ============================================
(function (root, factory) {
  if (typeof module === 'object' && module.exports && typeof window === 'undefined') {
    module.exports = factory();
  } else {
    root.MediaCollectorIdentityResolver = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STATUS = Object.freeze({
    RESOLVED: 'resolved',
    NEEDS_EVIDENCE: 'needs_evidence',
    CONFLICT: 'conflict',
    UNRESOLVED: 'unresolved'
  });

  const CONFIDENCE = Object.freeze({
    HIGH: 'high',
    MEDIUM: 'medium',
    LOW: 'low',
    CONFLICT: 'conflict'
  });

  // Evidence model (justified in docs/implementation report):
  // Independent groups with capped contributions so correlated signals are not double-counted.
  // Primary DOM/identity association is worth the most; metadata corroborates; timing/visibility
  // are supporting-only and can never alone reach a selection threshold.
  const RULES = Object.freeze({
    SCORE_HIGH: 50,
    SCORE_MEDIUM: 20,
    MARGIN_CONFLICT: 15,
    SOLE_PAGE_MIN_SCORE: 10,
    SOLE_PAGE_MIN_GROUPS: 2,
    GROUP_MAX: Object.freeze({
      dom_association: 50,
      content_context: 15,
      metadata: 15,
      page_context: 5,
      behavior: 8
    }),
    // Primary DOM association alternatives
    DIRECT_ELEMENT_URL: 50,
    DIRECT_CANDIDATE: 50,
    CONTAINER_MEDIA_IDENTITY: 50,
    CONTAINER_POST_IDENTITY: 35,
    UNIQUE_MEDIA_IN_MATCHED_POST: 10,
    PAGE_MEDIA_IDENTITY: 45,
    PAGE_POST_IDENTITY: 25,
    CONTAINER_MEDIA_INDEX: 15,
    POSTER_MATCH: 10,
    DURATION_TIGHT: 10,
    DURATION_LOOSE: 5,
    RESOLUTION_EXACT: 5,
    SAME_PAGE_CONTEXT: 5,
    TEMPORAL_SUPPORT: 3,
    VISIBILITY_SUPPORT: 2,
    PLAYBACK_SUPPORT: 2
  });

  const VOLATILE_QUERY_PARAMS = new Set([
    'bytestart', 'byteend', 'range', 'expires', 'expire', 'exp', 'oe', 'oh', 'sig', 'signature',
    'token', 'ttwid', 'policy', 'key-pair-id', 'ip', 'x-expires', 'x-amz-algorithm',
    'x-amz-credential', 'x-amz-date', 'x-amz-expires', 'x-amz-signedheaders', 'x-amz-signature',
    'x-goog-algorithm', 'x-goog-credential', 'x-goog-date', 'x-goog-expires',
    'x-goog-signedheaders', 'x-goog-signature', 'videoservice', 'vid', '_r', '_nc'
  ]);
  const STABLE_QUERY_PARAMS = ['v', 'id', 'item_id', 'video_id', 'asset_id', 'xpv_asset_id', 'clip_id', 'media_id'];

  function nowMs() { return Date.now(); }

  function safeString(v) {
    return v == null ? '' : String(v).trim();
  }

  function isBlobOrDataUrl(rawUrl) {
    return /^(?:blob:|data:)/i.test(String(rawUrl || ''));
  }

  function parseUrlSafe(rawUrl) {
    try {
      return new URL(String(rawUrl || ''));
    } catch {
      return null;
    }
  }

  function normalizeUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw) return { full: '', canonical: '', pathKey: '' };
    if (isBlobOrDataUrl(raw)) {
      return { full: raw, canonical: raw, pathKey: raw.split('?')[0] };
    }
    const u = parseUrlSafe(raw);
    if (!u) return { full: raw, canonical: raw.split('#')[0], pathKey: raw.split(/[?#]/)[0] };
    const host = u.hostname.toLowerCase().replace(/^www\./, '') + (u.port ? ':' + u.port : '');
    const path = u.pathname.replace(/\/+$/, '') || '/';
    const stable = new URLSearchParams();
    for (const key of STABLE_QUERY_PARAMS) {
      const val = u.searchParams.get(key);
      if (val && !/^[A-Za-z0-9_-]{120,}$/.test(val)) stable.set(key, val);
    }
    const qs = stable.toString();
    const canonical = `${host}${path}${qs ? '?' + qs : ''}`;
    return { full: raw, canonical, pathKey: `${host}${path}` };
  }

  function redactUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw) return '';
    if (isBlobOrDataUrl(raw)) return raw.split('?')[0];
    const u = parseUrlSafe(raw);
    if (!u) return raw.split(/[?#]/)[0].slice(0, 200);
    // Never expose query strings (signed CDN tokens/cookies) in diagnostics/logs.
    return `${u.protocol}//${u.host}${u.pathname}`;
  }

  function normalizePageKey(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw) return '';
    const u = parseUrlSafe(raw);
    if (!u) return raw.split('#')[0];
    const host = u.hostname.toLowerCase().replace(/^www\./, '') + (u.port ? ':' + u.port : '');
    const path = u.pathname.replace(/\/+$/, '') || '/';
    const stable = new URLSearchParams();
    for (const key of STABLE_QUERY_PARAMS) {
      const val = u.searchParams.get(key);
      if (val && val.length < 120) stable.set(key, val);
    }
    const qs = stable.toString();
    return `${host}${path}${qs ? '?' + qs : ''}`;
  }

  function toNumberOrNull(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function toNonNegativeNumberOrNull(v) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function uniqStrings(arr) {
    return [...new Set((arr || []).map((x) => safeString(x)).filter(Boolean))];
  }

  function canonicalMediaKey(platform, candidate) {
    const p = safeString(platform || (candidate && candidate.platform) || 'unknown');
    if (!candidate) return '';
    const mediaId = safeString(candidate.mediaId || candidate.mediaID);
    if (mediaId) return `${p}:media:${mediaId}`;
    const assetId = safeString(candidate.assetId);
    if (assetId) return `${p}:asset:${assetId}`;
    const identityId = safeString(candidate.identityId);
    if (identityId) return `${p}:id:${identityId}`;
    const norm = normalizeUrl(candidate.url || (candidate.variants && candidate.variants[0] && candidate.variants[0].url));
    return norm.canonical ? `${p}:url:${norm.canonical}` : '';
  }

  function normalizeVariants(raw, candidate) {
    const out = [];
    const seen = new Set();
    const list = Array.isArray(raw) && raw.length ? raw : [{ url: candidate.url, label: candidate.quality || 'Source' }];
    for (const v of list) {
      if (!v || !v.url) continue;
      const norm = normalizeUrl(v.url);
      const sig = `${norm.canonical}|${safeString(v.streamType)}|${safeString(v.audioUrl)}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      const item = {
        url: String(v.url),
        label: v.label || candidate.quality || 'Source'
      };
      for (const field of ['audioUrl', 'streamType', 'quality', 'dashUrl']) {
        if (v[field] != null) item[field] = v[field];
      }
      for (const field of ['isDash', 'hasAudio']) {
        if (v[field] != null) item[field] = Boolean(v[field]);
      }
      for (const field of ['width', 'height', 'bitrate', 'duration']) {
        if (Number.isFinite(v[field])) item[field] = v[field];
      }
      out.push(item);
    }
    return out;
  }

  function normalizeCandidate(raw, options = {}) {
    if (!raw || typeof raw !== 'object') return null;
    const platform = safeString(raw.platform || options.platform || 'unknown');
    const url = raw.url || raw.videoUrl || '';
    if (!url) return null;
    const variants = normalizeVariants(raw.variants, { ...raw, url });
    const sourceType = raw.candidateSource || raw.sourceType || options.source || 'unknown';
    const pageUrl = raw.pageUrl || options.defaultPageUrl || null;
    const pageUrlAssumedCurrentDoc = !raw.pageUrl && Boolean(options.defaultPageUrl);
    const candidate = {
      platform,
      url: String(url),
      variants,
      audioUrl: raw.audioUrl || null,
      dashUrl: raw.dashUrl || null,
      streamType: raw.streamType || null,
      isDash: Boolean(raw.isDash),
      hasAudio: raw.hasAudio !== false,
      audioPending: Boolean(raw.audioPending),
      quality: raw.quality || null,
      duration: toNumberOrNull(raw.duration),
      width: toNumberOrNull(raw.width),
      height: toNumberOrNull(raw.height),
      poster: raw.poster || null,
      permalink: raw.permalink || null,
      requiresPageContext: Boolean(raw.requiresPageContext),
      mediaId: safeString(raw.mediaId || raw.mediaID) || null,
      postId: safeString(raw.postId) || null,
      identityId: safeString(raw.identityId) || null,
      assetId: safeString(raw.assetId) || null,
      code: safeString(raw.code) || null,
      pk: safeString(raw.pk) || null,
      videoId: safeString(raw.videoId) || null,
      identitySource: raw.identitySource || null,
      sourcePath: raw.sourcePath || null,
      extractedBy: raw.extractedBy || null,
      source: raw.source || null,
      pageUrl,
      pageKey: pageUrl ? normalizePageKey(pageUrl) : '',
      pageUrlAssumedCurrentDoc,
      isAd: Boolean(raw.isAd),
      isActive: raw.isActive !== false,
      mediaIndex: (raw.mediaIndex != null && Number.isFinite(Number(raw.mediaIndex))) ? Number(raw.mediaIndex) :
        ((raw.carouselIndex != null && Number.isFinite(Number(raw.carouselIndex))) ? Number(raw.carouselIndex) : null),
      carouselIndex: (raw.carouselIndex != null && Number.isFinite(Number(raw.carouselIndex))) ? Number(raw.carouselIndex) : null,
      timestamp: toNonNegativeNumberOrNull(raw.timestamp),
      lastSeen: toNonNegativeNumberOrNull(raw.lastSeen),
      indexedAt: toNonNegativeNumberOrNull(raw.indexedAt),
      firstSeen: toNonNegativeNumberOrNull(raw.firstSeen),
      frameId: raw.frameId != null && Number.isFinite(Number(raw.frameId)) ? Number(raw.frameId) : null,
      candidateSource: sourceType,
      candidateSources: Array.isArray(raw.candidateSources) && raw.candidateSources.length ? raw.candidateSources.slice() : [sourceType],
      domDirect: Boolean(raw.domDirect || sourceType === 'dom-direct'),
      hlsInfo: raw.hlsInfo || null,
      _raw: raw
    };
    candidate.freshnessAt = Math.max(candidate.lastSeen || 0, candidate.timestamp || 0, candidate.indexedAt || 0) || null;
    candidate.canonicalMediaKey = canonicalMediaKey(platform, candidate);
    return candidate;
  }

  function candidateUrlCanonicalSet(candidate) {
    const set = new Set();
    const add = (u) => {
      if (!u) return;
      const n = normalizeUrl(u);
      if (n.canonical) set.add(n.canonical);
      if (n.pathKey) set.add('path:' + n.pathKey);
    };
    add(candidate.url);
    for (const v of candidate.variants || []) add(v.url);
    add(candidate.audioUrl);
    add(candidate.dashUrl);
    if (candidate.hlsInfo && Array.isArray(candidate.hlsInfo.childUrls)) {
      candidate.hlsInfo.childUrls.forEach(add);
    }
    return set;
  }

  function candidateIdentityValues(candidate) {
    return {
      mediaIds: uniqStrings([candidate.mediaId, candidate.pk, candidate.videoId]),
      postIds: uniqStrings([candidate.postId, candidate.code]),
      // identityId/assetId are shared between post and media depending on platform
      contextIds: uniqStrings([candidate.identityId, candidate.assetId])
    };
  }

  function sameLogicalMedia(a, b) {
    if (!a || !b) return false;
    const platformConflict = a.platform && b.platform && a.platform !== 'unknown' && b.platform !== 'unknown' && a.platform !== b.platform;

    const av = candidateIdentityValues(a);
    const bv = candidateIdentityValues(b);

    // Unique media identifiers, if both present, must agree.
    if (av.mediaIds.length && bv.mediaIds.length) {
      const sharedMedia = av.mediaIds.some((id) => bv.mediaIds.includes(id));
      if (!sharedMedia || platformConflict) return false;
    }
    if (a.mediaId && b.mediaId) return !platformConflict && a.mediaId === b.mediaId;

    // Shared normalized source URL (or variant) means same resource, even if platform labels differ.
    const aUrls = candidateUrlCanonicalSet(a);
    const bUrls = candidateUrlCanonicalSet(b);
    for (const key of aUrls) {
      if (bUrls.has(key)) return true;
    }

    if (platformConflict) return false;

    // Explicit assetId equality when neither has conflicting media IDs.
    if (a.assetId && b.assetId && a.assetId === b.assetId) return true;

    // Identity ID / post equality only when media-level identity does not conflict.
    if (a.identityId && b.identityId && a.identityId === b.identityId) {
      if (a.mediaId && b.mediaId) return a.mediaId === b.mediaId;
      return true;
    }
    return false;
  }

  function mergeGroups(members) {
    const priority = { extractor: 3, 'dom-direct': 2, network: 1, unknown: 0 };
    const sorted = [...members].sort((a, b) => (priority[b.candidateSource] || 0) - (priority[a.candidateSource] || 0));
    const identityMember = sorted.find((m) => m.candidateSource === 'extractor' && (m.mediaId || m.postId || m.identityId || m.assetId)) ||
      sorted.find((m) => m.mediaId || m.postId || m.identityId || m.assetId) || sorted[0];
    const directMember = sorted.find((m) => m.domDirect);
    const merged = {
      ...identityMember,
      variants: [],
      candidateSources: uniqStrings(members.flatMap((m) => m.candidateSources || [m.candidateSource])),
      memberCount: members.length,
      membersSummary: members.map((m) => ({
        source: m.candidateSource,
        extractedBy: m.extractedBy || null,
        pageUrl: m.pageUrl ? normalizePageKey(m.pageUrl) : null,
        url: redactUrl(m.url),
        mediaId: m.mediaId,
        postId: m.postId,
        identityId: m.identityId,
        assetId: m.assetId,
        scoreHints: null
      })),
      domDirect: Boolean(directMember),
      isAd: members.every((m) => m.isAd)
    };
    // Combined variants
    const seen = new Set();
    for (const m of sorted) {
      for (const v of m.variants || []) {
        const n = normalizeUrl(v.url);
        const sig = `${n.canonical}|${safeString(v.streamType)}|${safeString(v.audioUrl)}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        merged.variants.push(v);
      }
    }
    if (merged.variants.length === 0) merged.variants = normalizeVariants([], identityMember);
    merged.url = identityMember.url || (directMember && directMember.url) || sorted[0].url;
    // Prefer identity fields from identityMember; do not overwrite with weaker network values
    const pick = (field, fallbackFrom) => {
      for (const m of [identityMember, directMember, ...sorted]) {
        if (!m) continue;
        if (m[field] != null && m[field] !== '') return m[field];
      }
      return null;
    };
    for (const field of [
      'mediaId', 'postId', 'identityId', 'assetId', 'permalink', 'identitySource',
      'audioUrl', 'dashUrl', 'streamType', 'quality', 'poster', 'requiresPageContext',
      'sourcePath', 'extractedBy', 'source', 'hlsInfo', 'duration', 'width', 'height',
      'carouselIndex', 'mediaIndex', 'frameId', 'isActive'
    ]) {
      const val = pick(field);
      if (val != null) merged[field] = val;
    }
    merged.platform = identityMember.platform || sorted[0].platform;
    merged.canonicalMediaKey = canonicalMediaKey(merged.platform, merged);
    merged.pageUrl = identityMember.pageUrl || (directMember && directMember.pageUrl) || sorted[0].pageUrl || null;
    merged.pageKey = merged.pageUrl ? normalizePageKey(merged.pageUrl) : '';
    merged.pageUrlAssumedCurrentDoc = Boolean(identityMember.pageUrlAssumedCurrentDoc || (directMember && directMember.pageUrlAssumedCurrentDoc));
    merged.freshnessAt = Math.max(...members.map((m) => m.freshnessAt || 0)) || null;
    merged.candidateSource = merged.candidateSources.length > 1 ? 'merged' : merged.candidateSources[0];
    delete merged.membersSummary; // keep output compact? preserve count; diagnostics uses summary separately
    merged.memberSummaries = members.map((m) => ({
      source: m.candidateSource, extractedBy: m.extractedBy || null,
      url: redactUrl(m.url), mediaId: m.mediaId, postId: m.postId,
      identityId: m.identityId, assetId: m.assetId
    }));
    return merged;
  }

  function normalizeSnapshot(snapshot) {
    const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
    const el = s.element && typeof s.element === 'object' ? s.element : {};
    const container = s.container && typeof s.container === 'object' ? s.container : {};
    const rawEvidence = [
      ...(Array.isArray(s.identityEvidence) ? s.identityEvidence : []),
      ...(Array.isArray(container.identityEvidence) ? container.identityEvidence : [])
    ];
    const evidenceMap = new Map();
    for (const ev of rawEvidence) {
      if (!ev || ev.id == null) continue;
      const id = safeString(ev.id);
      if (!id) continue;
      const kind = ['media', 'post', 'unknown'].includes(ev.kind) ? ev.kind : 'unknown';
      const source = ev.source || 'unknown';
      const key = `${kind}|${source}|${id}`;
      if (evidenceMap.has(key)) continue;
      evidenceMap.set(key, {
        id,
        kind,
        source,
        confidence: ev.confidence || 'strong',
        mediaIndex: ev.mediaIndex != null && Number.isFinite(Number(ev.mediaIndex)) ? Number(ev.mediaIndex) : null,
        mediaCount: ev.mediaCount != null && Number.isFinite(Number(ev.mediaCount)) ? Number(ev.mediaCount) : null,
        containerSelector: ev.containerSelector || null,
        redactedHref: ev.href ? redactUrl(ev.href) : (ev.redactedHref || null)
      });
    }
    const identityEvidence = [...evidenceMap.values()];
    const pageUrl = s.pageUrl || (s.pageContext && s.pageContext.url) || '';
    const element = {
      token: el.token || null,
      isConnected: el.isConnected !== false,
      tagName: el.tagName || 'VIDEO',
      videoWidth: toNumberOrNull(el.videoWidth) || 0,
      videoHeight: toNumberOrNull(el.videoHeight) || 0,
      duration: toNumberOrNull(el.duration),
      currentTime: toNonNegativeNumberOrNull(el.currentTime),
      paused: el.paused === undefined ? null : Boolean(el.paused),
      ended: el.ended === undefined ? null : Boolean(el.ended),
      muted: el.muted === undefined ? null : Boolean(el.muted),
      readyState: el.readyState != null && Number.isFinite(Number(el.readyState)) ? Number(el.readyState) : null,
      playing: Boolean(el.playing || (el.paused === false && (el.ended !== true) && (Number(el.readyState) >= 2))),
      visibility: Number.isFinite(Number(el.visibility)) ? Math.max(0, Math.min(1, Number(el.visibility))) : 0,
      currentSrc: el.currentSrc || '',
      src: el.src || '',
      sources: Array.isArray(el.sources) ? el.sources.filter(Boolean) : [],
      poster: el.poster || '',
      videoCountOnPage: el.videoCountOnPage != null && Number.isFinite(Number(el.videoCountOnPage)) ? Number(el.videoCountOnPage) : null,
      videoIndexOnPage: el.videoIndexOnPage != null && Number.isFinite(Number(el.videoIndexOnPage)) ? Number(el.videoIndexOnPage) : null,
      firstSeenAt: toNonNegativeNumberOrNull(el.firstSeenAt),
      lastActivityAt: toNonNegativeNumberOrNull(el.lastActivityAt),
      lastPlayedAt: toNonNegativeNumberOrNull(el.lastPlayedAt),
      loadedAt: toNonNegativeNumberOrNull(el.loadedAt),
      srcChangedAt: toNonNegativeNumberOrNull(el.srcChangedAt),
      srcHistory: Array.isArray(el.srcHistory) ? el.srcHistory.slice(-10) : []
    };
    return {
      platform: s.platform || null,
      pageUrl,
      pageKey: pageUrl ? normalizePageKey(pageUrl) : '',
      capturedAt: Number.isFinite(Number(s.capturedAt)) ? Number(s.capturedAt) : nowMs(),
      frameId: s.frameId != null && Number.isFinite(Number(s.frameId)) ? Number(s.frameId) : 0,
      element,
      container: {
        mediaIndex: container.mediaIndex != null && Number.isFinite(Number(container.mediaIndex)) ? Number(container.mediaIndex) : null,
        mediaCount: container.mediaCount != null && Number.isFinite(Number(container.mediaCount)) ? Number(container.mediaCount) : null,
        posterUrls: Array.isArray(container.posterUrls) ? container.posterUrls.filter(Boolean) : [],
        identityContainerTag: container.identityContainerTag || null,
        containerSelector: container.containerSelector || null
      },
      identityEvidence,
      pageContext: {
        url: pageUrl,
        videoCount: s.pageContext && Number.isFinite(Number(s.pageContext.videoCount))
          ? Number(s.pageContext.videoCount)
          : (element.videoCountOnPage != null ? element.videoCountOnPage : null),
        frameId: s.frameId != null && Number.isFinite(Number(s.frameId)) ? Number(s.frameId) : 0
      }
    };
  }

  function evidenceMatchesCandidate(ev, candidate) {
    const id = safeString(ev.id);
    if (!id) return { matched: false, kind: null };
    const values = candidateIdentityValues(candidate);
    if (values.mediaIds.includes(id)) return { matched: true, kind: 'media' };
    if (values.postIds.includes(id)) return { matched: true, kind: 'post' };
    if (values.contextIds.includes(id)) return { matched: true, kind: ev.kind || 'post' };
    return { matched: false, kind: null };
  }

  function snapshotUrlCanonicalSet(snapshot) {
    const set = new Set();
    const add = (u) => {
      if (!u || isBlobOrDataUrl(u)) return;
      const n = normalizeUrl(u);
      if (n.canonical) set.add(n.canonical);
    };
    const el = snapshot.element;
    add(el.currentSrc);
    add(el.src);
    for (const s of el.sources || []) add(s);
    return set;
  }

  function candidatePostKey(candidate) {
    return safeString(candidate.postId || candidate.identityId || candidate.code || '');
  }

  function evaluateCandidate(candidate, snapshot, context) {
    const evidence = [];
    const contradictions = [];
    const groupScores = {
      dom_association: 0,
      content_context: 0,
      metadata: 0,
      page_context: 0,
      behavior: 0
    };
    const primarySupports = [];
    let hardRejected = false;
    const rejectReasons = [];

    const addSupport = (group, type, points, strength, source, detail) => {
      evidence.push({ group, type, points, strength, source, detail });
    };
    const addContradiction = (type, severity, source, detail) => {
      contradictions.push({ type, severity, source, detail });
      if (severity === 'hard') {
        hardRejected = true;
        rejectReasons.push(type);
      }
    };
    const capGroup = (group, value) => Math.min(RULES.GROUP_MAX[group], value);

    // Basic validity/context eliminations
    if (candidate.isAd) {
      addContradiction('ad_candidate', 'hard', 'network', 'candidate classified as ad');
    }
    if (candidate.frameId != null && snapshot.frameId != null && candidate.frameId !== snapshot.frameId) {
      addContradiction('frame_mismatch', 'hard', 'network', `request frame ${candidate.frameId} != selected frame ${snapshot.frameId}`);
    }
    if (candidate.pageKey && snapshot.pageKey && candidate.pageKey !== snapshot.pageKey) {
      addContradiction('stale_page_candidate', 'hard', 'page', `candidate page ${candidate.pageKey} != selected page ${snapshot.pageKey}`);
    }
    if (candidate.isActive === false) {
      addContradiction('inactive_candidate', 'hard', 'network', 'candidate marked inactive by background tab state');
    }

    const snapUrls = snapshotUrlCanonicalSet(snapshot);
    const candUrls = candidateUrlCanonicalSet(candidate);

    // 1. Primary DOM / identity association
    const isDirect = candidate.domDirect || candidate.candidateSource === 'dom-direct';
    let directUrlMatch = false;
    if (isDirect) {
      primarySupports.push({ type: 'direct_element_candidate', points: RULES.DIRECT_CANDIDATE, strength: 'direct', source: 'dom-element', detail: 'candidate extracted directly from the selected video element' });
      directUrlMatch = true;
    } else if (snapUrls.size > 0 && candUrls.size > 0) {
      for (const key of candUrls) {
        if (snapUrls.has(key)) {
          directUrlMatch = true;
          primarySupports.push({ type: 'element_url_match', points: RULES.DIRECT_ELEMENT_URL, strength: 'direct', source: 'dom-element-url', detail: 'candidate URL/variant matches selected element currentSrc/src/source URL' });
          break;
        }
      }
    }

    // Container/page identity evidence matching
    let matchedMediaIdentity = null;
    let matchedPostIdentity = null;
    let matchedPagePostIdentity = null;
    let matchedPageMediaIdentity = null;
    const strongContainerEvidence = snapshot.identityEvidence.filter((e) => e.source !== 'page-url' && e.confidence !== 'weak');
    const identityValues = candidateIdentityValues(candidate);
    const hasCandidateIdentity = identityValues.mediaIds.length > 0 || identityValues.postIds.length > 0 || identityValues.contextIds.length > 0;

    for (const ev of snapshot.identityEvidence) {
      const match = evidenceMatchesCandidate(ev, candidate);
      if (!match.matched) continue;
      const isPage = ev.source === 'page-url';
      const isMediaKind = ev.kind === 'media' || match.kind === 'media';
      if (isPage) {
        if (isMediaKind) {
          if (!matchedPageMediaIdentity || matchedPageMediaIdentity.id !== ev.id) matchedPageMediaIdentity = ev;
        } else {
          if (!matchedPagePostIdentity || matchedPagePostIdentity.id !== ev.id) matchedPagePostIdentity = ev;
        }
      } else if (isMediaKind) {
        if (!matchedMediaIdentity || matchedMediaIdentity.id !== ev.id) matchedMediaIdentity = ev;
      } else {
        if (!matchedPostIdentity || matchedPostIdentity.id !== ev.id) matchedPostIdentity = ev;
      }
    }

    if (!directUrlMatch && matchedMediaIdentity) {
      primarySupports.push({
        type: 'container_media_identity_match',
        points: RULES.CONTAINER_MEDIA_IDENTITY,
        strength: 'strong',
        source: matchedMediaIdentity.source,
        detail: `selected element container identity (${matchedMediaIdentity.kind}) matches candidate media identity ${matchedMediaIdentity.id}`
      });
    }
    if (!directUrlMatch && matchedPostIdentity) {
      let uniqueBonus = 0;
      const postKey = candidatePostKey(candidate);
      if (postKey && context.postMediaCounts.get(postKey) === 1) uniqueBonus = RULES.UNIQUE_MEDIA_IN_MATCHED_POST;
      primarySupports.push({
        type: 'container_post_identity_match',
        points: RULES.CONTAINER_POST_IDENTITY,
        strength: 'strong',
        source: matchedPostIdentity.source,
        detail: `selected element container post identity matches candidate post identity ${matchedPostIdentity.id}`
      });
      if (uniqueBonus) {
        primarySupports.push({
          type: 'unique_media_in_matched_post',
          points: uniqueBonus,
          strength: 'strong',
          source: 'resolver-uniqueness',
          detail: 'only one candidate media item belongs to the matched post identity'
        });
      }
    }
    if (!directUrlMatch && !matchedMediaIdentity && !matchedPostIdentity && matchedPageMediaIdentity) {
      primarySupports.push({
        type: 'page_media_identity_match',
        points: RULES.PAGE_MEDIA_IDENTITY,
        strength: 'moderate',
        source: 'page-url',
        detail: `page URL media identity matches candidate ${matchedPageMediaIdentity.id}`
      });
    }
    if (!directUrlMatch && !matchedMediaIdentity && !matchedPostIdentity && !matchedPageMediaIdentity && matchedPagePostIdentity) {
      let uniqueBonus = 0;
      const postKey = candidatePostKey(candidate);
      if (postKey && context.postMediaCounts.get(postKey) === 1) uniqueBonus = RULES.UNIQUE_MEDIA_IN_MATCHED_POST;
      primarySupports.push({
        type: 'page_post_identity_match',
        points: RULES.PAGE_POST_IDENTITY + uniqueBonus,
        strength: 'moderate',
        source: 'page-url',
        detail: `page URL post identity matches candidate post ${matchedPagePostIdentity.id}${uniqueBonus ? ' (sole media in post)' : ''}`
      });
    }

    // Identity contradiction: strong container identity exists but extractor candidate claims a different identity
    if (strongContainerEvidence.length > 0 && hasCandidateIdentity &&
      (candidate.candidateSource === 'extractor' || (candidate.candidateSources || []).includes('extractor'))) {
      const anyMatch = strongContainerEvidence.some((ev) => evidenceMatchesCandidate(ev, candidate).matched);
      if (!anyMatch) {
        addContradiction('identity_conflict', 'hard', 'dom-vs-extractor', `selected element identity (${strongContainerEvidence.map(e => e.id).join(',')}) conflicts with candidate identity (${[
          ...identityValues.mediaIds, ...identityValues.postIds, ...identityValues.contextIds
        ].join(',')})`);
      }
    }

    if (primarySupports.length > 0) {
      const maxPoints = Math.max(...primarySupports.map((p) => p.points));
      const distinctTypes = new Set(primarySupports.map((p) => p.type));
      let primaryScore = maxPoints;
      if (primarySupports.some((p) => p.type === 'unique_media_in_matched_post')) {
        // Uniqueness bonus belongs to the container post identity evidence
        const containerPost = primarySupports.find((p) => p.type === 'container_post_identity_match');
        if (containerPost) primaryScore = Math.min(RULES.GROUP_MAX.dom_association, containerPost.points + RULES.UNIQUE_MEDIA_IN_MATCHED_POST);
      } else if (distinctTypes.size >= 2 && !(isDirect && distinctTypes.size === 1)) {
        primaryScore = Math.min(RULES.GROUP_MAX.dom_association, maxPoints + 5);
      }
      // page_post_identity_match already includes unique bonus in its points
      if (primarySupports.some((p) => p.type === 'page_post_identity_match')) {
        const pagePost = primarySupports.find((p) => p.type === 'page_post_identity_match');
        if (pagePost && primaryScore < pagePost.points) primaryScore = Math.min(RULES.GROUP_MAX.dom_association, pagePost.points);
      }
      groupScores.dom_association = capGroup('dom_association', primaryScore);
      for (const p of primarySupports) addSupport('dom_association', p.type, p.points, p.strength, p.source, p.detail);
    }

    // 2. Content context: media index and poster
    let contentContextScore = 0;
    const container = snapshot.container;
    if (container.mediaCount != null && container.mediaCount > 1 && container.mediaIndex != null && candidate.mediaIndex != null) {
      if (Number(candidate.mediaIndex) === Number(container.mediaIndex)) {
        contentContextScore += RULES.CONTAINER_MEDIA_INDEX;
        addSupport('content_context', 'container_media_index_match', RULES.CONTAINER_MEDIA_INDEX, 'strong', 'dom-container', `selected element is media #${container.mediaIndex + 1}/${container.mediaCount}; candidate index matches`);
      } else {
        addContradiction('media_index_mismatch', 'hard', 'dom-container', `selected element media index ${container.mediaIndex} != candidate media index ${candidate.mediaIndex} (container has ${container.mediaCount} videos)`);
      }
    }
    const posterNorm = candidate.poster ? normalizeUrl(candidate.poster).canonical : '';
    if (posterNorm) {
      const posterUrls = uniqStrings([snapshot.element.poster, ...(container.posterUrls || [])])
        .map((u) => normalizeUrl(u).canonical).filter(Boolean);
      if (posterUrls.includes(posterNorm)) {
        contentContextScore = Math.max(contentContextScore, RULES.POSTER_MATCH);
        if (contentContextScore >= RULES.CONTAINER_MEDIA_INDEX) {
          contentContextScore = Math.min(RULES.GROUP_MAX.content_context, contentContextScore + 0);
        }
        addSupport('content_context', 'poster_match', RULES.POSTER_MATCH, 'moderate', 'dom-poster', 'candidate poster/thumbnail matches selected element or its content container');
      }
    }
    groupScores.content_context = capGroup('content_context', contentContextScore);

    // 3. Metadata agreement (skip for direct candidate: metadata was read from the same DOM element)
    let metadataScore = 0;
    if (!isDirect) {
      const dur = snapshot.element.duration;
      const candDur = candidate.duration || (candidate.variants && candidate.variants.find((v) => Number.isFinite(v.duration))?.duration) || null;
      if (dur != null && candDur != null) {
        const diff = Math.abs(dur - candDur);
        const tolTight = Math.max(0.75, dur * 0.08);
        const tolLoose = Math.max(2.0, dur * 0.25);
        if (diff <= tolTight) {
          metadataScore += RULES.DURATION_TIGHT;
          addSupport('metadata', 'duration_match_tight', RULES.DURATION_TIGHT, 'moderate', 'metadata', `duration ${candDur}s matches element ${dur}s`);
        } else if (diff <= tolLoose) {
          metadataScore += RULES.DURATION_LOOSE;
          addSupport('metadata', 'duration_match_loose', RULES.DURATION_LOOSE, 'weak', 'metadata', `duration ${candDur}s loosely matches element ${dur}s`);
        } else if (diff > Math.max(3, dur * 0.5)) {
          addContradiction('duration_conflict', 'hard', 'metadata', `candidate duration ${candDur}s conflicts with element duration ${dur}s`);
        } else {
          addContradiction('duration_mismatch', 'soft', 'metadata', `candidate duration ${candDur}s differs from element duration ${dur}s`);
        }
      }
      const elemW = snapshot.element.videoWidth;
      const elemH = snapshot.element.videoHeight;
      if (elemW > 0 && elemH > 0) {
        const dims = [];
        if (candidate.width && candidate.height) dims.push({ width: candidate.width, height: candidate.height });
        for (const v of candidate.variants || []) {
          if (Number.isFinite(v.width) && v.width > 0 && Number.isFinite(v.height) && v.height > 0) dims.push({ width: v.width, height: v.height });
        }
        if (candidate.hlsInfo) {
          const hv = [candidate.hlsInfo.topVariant, ...(candidate.hlsInfo.variants || [])].filter(Boolean);
          for (const v of hv) {
            if (Number.isFinite(v.height) && v.height > 0) {
              dims.push({ width: Number.isFinite(v.width) && v.width > 0 ? v.width : 0, height: v.height });
            }
          }
        }
        let exact = false;
        let near = false;
        for (const d of dims) {
          if (d.width > 0) {
            if (Math.abs(d.height - elemH) <= 2 && Math.abs(d.width - elemW) <= 2) exact = true;
            else if (Math.abs(d.height - elemH) <= 120) near = true;
          } else {
            if (Math.abs(d.height - elemH) <= 2) exact = true;
            else if (Math.abs(d.height - elemH) <= 120) near = true;
          }
        }
        if (exact) {
          metadataScore += RULES.RESOLUTION_EXACT;
          addSupport('metadata', 'resolution_match_exact', RULES.RESOLUTION_EXACT, 'moderate', 'metadata', `candidate dimensions include ${elemW}x${elemH}`);
        } else if (near) {
          metadataScore += 2;
          addSupport('metadata', 'resolution_match_near', 2, 'weak', 'metadata', `candidate dimensions near ${elemW}x${elemH}`);
        } else if (dims.length > 0 && !candidate.hlsInfo && candidate.streamType !== 'hls') {
          const topH = candidate.height || Math.max(...dims.map((d) => d.height));
          if (Math.abs(topH - elemH) > 240) {
            addContradiction('resolution_mismatch', 'soft', 'metadata', `candidate height ${topH} far from element height ${elemH}`);
          }
        }
      }
    }
    groupScores.metadata = capGroup('metadata', metadataScore);

    // 4. Page context
    if (candidate.pageKey && snapshot.pageKey) {
      if (candidate.pageKey === snapshot.pageKey) {
        groupScores.page_context = RULES.SAME_PAGE_CONTEXT;
        addSupport('page_context', 'same_page_context', RULES.SAME_PAGE_CONTEXT, 'supporting', 'page', 'candidate belongs to the currently selected page/document');
      }
    } else if (candidate.pageUrlAssumedCurrentDoc && snapshot.pageKey) {
      groupScores.page_context = RULES.SAME_PAGE_CONTEXT;
      addSupport('page_context', 'extractor_current_document', RULES.SAME_PAGE_CONTEXT, 'supporting', 'extractor', 'extractor candidate was extracted from the current document');
    }

    // 5. Behavior/temporal/visibility (supporting only; never sufficient alone)
    const hasAnyCoreSupport = groupScores.dom_association > 0 || groupScores.content_context > 0 || groupScores.metadata > 0;
    if (hasAnyCoreSupport) {
      const capturedAt = snapshot.capturedAt;
      const freshAt = candidate.freshnessAt;
      let behaviorScore = 0;
      if (freshAt != null && Number.isFinite(freshAt) && Math.abs(capturedAt - freshAt) <= 8000) {
        behaviorScore += RULES.TEMPORAL_SUPPORT;
        addSupport('behavior', 'temporal_activity_near_collect', RULES.TEMPORAL_SUPPORT, 'weak', 'network-timing', 'media activity/timestamp occurred near the collect action (supporting only)');
      } else if (freshAt != null && snapshot.element.firstSeenAt != null && freshAt < snapshot.element.firstSeenAt - 1500) {
        addSupport('behavior', 'preloaded_before_element', 0, 'weak', 'network-timing', 'candidate network activity predates selected element (preload; no bonus)');
      }
      if (groupScores.dom_association > 0) {
        if (snapshot.element.visibility > 0.05) {
          behaviorScore += RULES.VISIBILITY_SUPPORT;
          addSupport('behavior', 'element_visible', RULES.VISIBILITY_SUPPORT, 'weak', 'dom-visibility', 'selected element is visible in viewport (supporting only)');
        }
        if (snapshot.element.playing && snapshot.element.readyState != null && snapshot.element.readyState >= 2) {
          behaviorScore += RULES.PLAYBACK_SUPPORT;
          addSupport('behavior', 'element_playing', RULES.PLAYBACK_SUPPORT, 'weak', 'dom-playback', 'selected element is actively playing (supporting only)');
        }
      }
      groupScores.behavior = capGroup('behavior', behaviorScore);
    }

    let score = 0;
    for (const g of Object.keys(groupScores)) score += groupScores[g];
    // Soft contradictions slightly reduce confidence but do not eliminate alone.
    const softCount = contradictions.filter((c) => c.severity === 'soft').length;
    if (softCount > 0) score = Math.max(0, score - Math.min(10, softCount * 5));

    // support groups for sole-page rule: only count groups with points > 0
    const supportGroups = Object.keys(groupScores).filter((g) => groupScores[g] > 0);
    const candidateStatus = hardRejected ? 'rejected' : 'candidate';
    return {
      candidate,
      status: candidateStatus,
      score,
      groupScores,
      supportGroups,
      evidence,
      contradictions,
      hardRejected,
      rejectReasons,
      hasPrimary: groupScores.dom_association > 0,
      hasCoreSupport: hasAnyCoreSupport
    };
  }

  function diagnosticCandidate(evaluation, selected) {
    const c = evaluation.candidate;
    return {
      key: c.canonicalMediaKey,
      status: selected ? 'selected' : (evaluation.hardRejected ? 'rejected' : 'candidate'),
      score: evaluation.score,
      confidence: evaluation.hardRejected ? CONFIDENCE.LOW : (evaluation.score >= RULES.SCORE_HIGH ? CONFIDENCE.HIGH : (evaluation.score >= RULES.SCORE_MEDIUM ? CONFIDENCE.MEDIUM : CONFIDENCE.LOW)),
      candidateSources: c.candidateSources,
      candidateSource: c.candidateSource,
      platform: c.platform,
      mediaId: c.mediaId,
      postId: c.postId,
      identityId: c.identityId,
      assetId: c.assetId,
      canonicalMediaKey: c.canonicalMediaKey,
      url: redactUrl(c.url),
      mediaIndex: c.mediaIndex,
      duration: c.duration,
      width: c.width,
      height: c.height,
      quality: c.quality,
      page: c.pageKey || null,
      memberCount: c.memberCount || 1,
      groupScores: evaluation.groupScores,
      supportGroups: evaluation.supportGroups,
      evidence: evaluation.evidence,
      contradictions: evaluation.contradictions,
      rejectReasons: evaluation.rejectReasons
    };
  }

  function mergeExtractorCandidates(existing, incoming) {
    const all = [...(existing || []), ...(incoming || [])];
    const groups = [];
    for (const raw of all) {
      const c = raw && raw.candidateSource ? raw : normalizeCandidate(raw, { source: raw ? (raw.candidateSource || 'extractor') : 'extractor' });
      if (!c) continue;
      let found = null;
      for (const g of groups) {
        if (g.members.some((m) => sameLogicalMedia(m, c))) { found = g; break; }
      }
      if (found) found.members.push(c);
      else groups.push({ members: [c] });
    }
    return groups.map((g) => mergeGroups(g.members));
  }

  function resolve(input = {}) {
    const snapshot = normalizeSnapshot(input.snapshot);
    const platform = input.platform || snapshot.platform || null;
    const rawExtractor = Array.isArray(input.extractorCandidates) ? input.extractorCandidates : [];
    const rawNetwork = Array.isArray(input.networkCandidates) ? input.networkCandidates : [];
    const rawDirect = Array.isArray(input.directCandidates) ? input.directCandidates : [];

    const normalized = [];
    for (const raw of rawExtractor) {
      const c = normalizeCandidate(raw, { platform, source: 'extractor', defaultPageUrl: snapshot.pageUrl });
      if (c) normalized.push(c);
    }
    for (const raw of rawNetwork) {
      const c = normalizeCandidate(raw, { platform: raw.platform || platform, source: 'network' });
      if (c) normalized.push(c);
    }
    for (const raw of rawDirect) {
      const c = normalizeCandidate(raw, { platform: raw.platform || platform, source: 'dom-direct', defaultPageUrl: snapshot.pageUrl });
      if (c) { c.domDirect = true; normalized.push(c); }
    }

    // Group candidates representing the same logical media item
    const memberGroups = [];
    for (const c of normalized) {
      let found = null;
      for (const g of memberGroups) {
        if (g.some((m) => sameLogicalMedia(m, c))) { found = g; break; }
      }
      if (found) found.push(c);
      else memberGroups.push([c]);
    }
    const candidates = memberGroups.map((members) => mergeGroups(members));

    // Count candidates per post identity for the unique-media-in-post rule
    const postMediaCounts = new Map();
    for (const c of candidates) {
      const key = candidatePostKey(c);
      if (!key) continue;
      postMediaCounts.set(key, (postMediaCounts.get(key) || 0) + 1);
    }
    const context = { postMediaCounts, snapshot };

    const evaluations = candidates.map((c) => evaluateCandidate(c, snapshot, context));

    // Global conflicting DOM identity evidence (e.g., two different strong post links in one container)
    const strongByKind = { media: new Set(), post: new Set() };
    for (const ev of snapshot.identityEvidence) {
      if (ev.source === 'page-url' || ev.confidence === 'weak') continue;
      if (ev.kind === 'media') strongByKind.media.add(ev.id);
      else if (ev.kind === 'post') strongByKind.post.add(ev.id);
    }
    const identityEvidenceConflict = strongByKind.media.size > 1 || strongByKind.post.size > 1;
    const globalContradictions = [];
    if (identityEvidenceConflict) {
      globalContradictions.push({
        type: 'conflicting_dom_identity_evidence',
        severity: 'hard',
        source: 'dom-container',
        detail: `selected element container yielded conflicting strong identities (${[
          ...strongByKind.media, ...strongByKind.post
        ].join(',')})`
      });
    }

    const remaining = evaluations.filter((e) => !e.hardRejected);
    // Deterministic ordering: score desc, then canonical key asc. Timestamp is NOT a tie-breaker.
    remaining.sort((a, b) => (b.score - a.score) ||
      (a.candidate.canonicalMediaKey < b.candidate.canonicalMediaKey ? -1 : a.candidate.canonicalMediaKey > b.candidate.canonicalMediaKey ? 1 : 0));

    const rejectedEvaluations = evaluations.filter((e) => e.hardRejected);

    let status = STATUS.UNRESOLVED;
    let confidence = CONFIDENCE.LOW;
    let selectedEval = null;
    let reason = '';
    const rulesApplied = [];

    if (identityEvidenceConflict) {
      status = STATUS.CONFLICT;
      confidence = CONFIDENCE.CONFLICT;
      reason = 'Conflicting strong identity evidence in the selected media container; refusing automatic selection.';
      rulesApplied.push('conflicting_dom_identity_evidence');
    } else if (remaining.length === 0) {
      const conflictTypes = new Set([
        'identity_conflict', 'stale_page_candidate', 'duration_conflict',
        'media_index_mismatch', 'frame_mismatch'
      ]);
      const hasConflict = rejectedEvaluations.some((e) =>
        e.contradictions.some((c) => c.severity === 'hard' && conflictTypes.has(c.type))
      );
      if (hasConflict) {
        status = STATUS.CONFLICT;
        confidence = CONFIDENCE.CONFLICT;
        reason = 'All discovered candidates conflict with the selected element identity/page; refusing automatic selection.';
      } else {
        status = STATUS.UNRESOLVED;
        confidence = CONFIDENCE.LOW;
        reason = 'No media candidate compatible with the selected element was found.';
      }
      rulesApplied.push('all_candidates_rejected_or_absent');
    } else {
      const top = remaining[0];
      const second = remaining[1] || null;
      const margin = second ? top.score - second.score : Infinity;

      if (top.score >= RULES.SCORE_HIGH && (!second || margin >= RULES.MARGIN_CONFLICT)) {
        status = STATUS.RESOLVED;
        confidence = CONFIDENCE.HIGH;
        selectedEval = top;
        reason = `Top candidate scored ${top.score} (>= ${RULES.SCORE_HIGH}) with margin ${second ? margin : '∞'} (>= ${RULES.MARGIN_CONFLICT}) and no hard contradictions.`;
        rulesApplied.push('high_score_and_margin');
      } else if (top.score >= RULES.SCORE_HIGH && second && margin < RULES.MARGIN_CONFLICT) {
        if (second.score >= RULES.SCORE_MEDIUM) {
          status = STATUS.CONFLICT;
          confidence = CONFIDENCE.CONFLICT;
          reason = `Competing candidates have similar confidence (${top.score} vs ${second.score}); refusing automatic selection.`;
          rulesApplied.push('competing_high_confidence_candidates');
        } else {
          status = STATUS.RESOLVED;
          confidence = CONFIDENCE.HIGH;
          selectedEval = top;
          reason = `Top candidate scored ${top.score} and the next candidate is materially weaker (${second.score}).`;
          rulesApplied.push('high_score_clear_margin');
        }
      } else if (top.score >= RULES.SCORE_MEDIUM && second && margin < RULES.MARGIN_CONFLICT &&
        second.score >= RULES.SCORE_MEDIUM && second.candidate.canonicalMediaKey !== top.candidate.canonicalMediaKey) {
        status = STATUS.CONFLICT;
        confidence = CONFIDENCE.CONFLICT;
        reason = `Competing candidates have similar confidence (${top.score} vs ${second.score}); refusing automatic selection.`;
        rulesApplied.push('competing_candidates_similar_confidence');
      } else if (remaining.length === 1 && top.score >= RULES.SOLE_PAGE_MIN_SCORE &&
        top.supportGroups.length >= RULES.SOLE_PAGE_MIN_GROUPS &&
        snapshot.pageContext.videoCount === 1 &&
        groupScore(top, 'page_context') > 0 &&
        top.candidate.pageKey === snapshot.pageKey &&
        top.contradictions.every((c) => c.severity !== 'hard')) {
        status = STATUS.RESOLVED;
        confidence = CONFIDENCE.HIGH;
        selectedEval = top;
        reason = `Sole compatible candidate (${top.score}) on a single-video page with ${top.supportGroups.length} independent supporting signal groups.`;
        rulesApplied.push('sole_compatible_candidate_single_video_page');
      } else if (top.score >= RULES.SCORE_MEDIUM) {
        status = STATUS.NEEDS_EVIDENCE;
        confidence = CONFIDENCE.MEDIUM;
        reason = `Top candidate scored ${top.score}, which is plausible but below the automatic-selection threshold (${RULES.SCORE_HIGH})${second ? `; next candidate scored ${second.score}` : ''}. Additional evidence/resolution is required.`;
        rulesApplied.push('medium_confidence_needs_evidence');
      } else {
        status = STATUS.UNRESOLVED;
        confidence = CONFIDENCE.LOW;
        reason = `Top candidate scored only ${top.score}; evidence is too weak to select safely.`;
        rulesApplied.push('low_confidence_unresolved');
      }
    }

    const selectedCandidate = selectedEval ? stripCandidate(selectedEval.candidate) : null;
    const diagnostics = {
      version: 1,
      generatedAt: nowMs(),
      status,
      confidence,
      score: selectedEval ? selectedEval.score : (remaining[0] ? remaining[0].score : 0),
      selectedKey: selectedEval ? selectedEval.candidate.canonicalMediaKey : null,
      selectedReason: reason,
      rulesApplied,
      thresholdRules: {
        highScore: RULES.SCORE_HIGH,
        mediumScore: RULES.SCORE_MEDIUM,
        conflictMargin: RULES.MARGIN_CONFLICT,
        solePageMinScore: RULES.SOLE_PAGE_MIN_SCORE
      },
      snapshot: {
        platform,
        page: snapshot.pageKey || null,
        capturedAt: snapshot.capturedAt,
        elementToken: snapshot.element.token,
        elementConnected: snapshot.element.isConnected,
        currentSrc: redactUrl(snapshot.element.currentSrc),
        sources: uniqStrings([snapshot.element.src, ...snapshot.element.sources]).map(redactUrl),
        duration: snapshot.element.duration,
        videoWidth: snapshot.element.videoWidth,
        videoHeight: snapshot.element.videoHeight,
        visibility: snapshot.element.visibility,
        playing: snapshot.element.playing,
        paused: snapshot.element.paused,
        readyState: snapshot.element.readyState,
        videoCountOnPage: snapshot.pageContext.videoCount,
        containerMediaIndex: snapshot.container.mediaIndex,
        containerMediaCount: snapshot.container.mediaCount,
        identityEvidence: snapshot.identityEvidence.map((e) => ({
          id: e.id, kind: e.kind, source: e.source, confidence: e.confidence,
          mediaIndex: e.mediaIndex, mediaCount: e.mediaCount, redactedHref: e.redactedHref
        }))
      },
      candidates: evaluations.map((e) => diagnosticCandidate(e, selectedEval === e)),
      rejectedCandidates: rejectedEvaluations.map((e) => diagnosticCandidate(e, false)),
      contradictions: [
        ...globalContradictions,
        ...evaluations.flatMap((e) => e.contradictions.map((c) => ({ ...c, candidateKey: e.candidate.canonicalMediaKey })))
      ],
      candidatesEvaluated: evaluations.length,
      candidatesCompatible: remaining.length
    };

    return {
      status,
      confidence,
      score: selectedEval ? selectedEval.score : (remaining[0] ? remaining[0].score : 0),
      selected: selectedCandidate,
      selectedEvaluation: selectedEval,
      diagnostics,
      snapshot,
      candidates
    };
  }

  function groupScore(evalObj, group) {
    return evalObj && evalObj.groupScores ? (evalObj.groupScores[group] || 0) : 0;
  }

  function stripCandidate(c) {
    if (!c) return null;
    const out = {
      platform: c.platform,
      url: c.url,
      variants: c.variants,
      audioUrl: c.audioUrl,
      dashUrl: c.dashUrl,
      streamType: c.streamType,
      isDash: c.isDash,
      hasAudio: c.hasAudio,
      audioPending: c.audioPending,
      quality: c.quality,
      duration: c.duration,
      width: c.width,
      height: c.height,
      poster: c.poster,
      permalink: c.permalink,
      requiresPageContext: c.requiresPageContext,
      mediaId: c.mediaId,
      postId: c.postId,
      identityId: c.identityId,
      assetId: c.assetId,
      identitySource: c.identitySource,
      sourcePath: c.sourcePath,
      extractedBy: c.extractedBy,
      source: c.source,
      pageUrl: c.pageUrl,
      isActive: c.isActive,
      mediaIndex: c.mediaIndex,
      carouselIndex: c.carouselIndex,
      canonicalMediaKey: c.canonicalMediaKey,
      candidateSource: c.candidateSource,
      candidateSources: c.candidateSources,
      domDirect: c.domDirect,
      memberCount: c.memberCount || 1
    };
    for (const key of Object.keys(out)) {
      if (out[key] === undefined) out[key] = null;
    }
    return out;
  }

  function buildSelectionSnapshot(input = {}) {
    const result = input.result || {};
    const snapshot = normalizeSnapshot(input.snapshot);
    const selected = result.selected || null;
    const createdAt = snapshot.capturedAt;
    const snapshotId = input.snapshotId || `sel_${createdAt}_${Math.random().toString(36).slice(2, 8)}`;
    const safe = {
      version: 1,
      snapshotId,
      createdAt,
      resolvedAt: nowMs(),
      platform: snapshot.platform || (selected && selected.platform) || null,
      page: {
        path: snapshot.pageKey || null,
        redactedUrl: redactUrl(snapshot.pageUrl),
        videoCount: snapshot.pageContext.videoCount
      },
      element: {
        token: snapshot.element.token,
        isConnected: snapshot.element.isConnected,
        duration: snapshot.element.duration,
        videoWidth: snapshot.element.videoWidth,
        videoHeight: snapshot.element.videoHeight,
        visibility: snapshot.element.visibility,
        playing: snapshot.element.playing,
        paused: snapshot.element.paused,
        readyState: snapshot.element.readyState,
        currentSrc: redactUrl(snapshot.element.currentSrc),
        sources: uniqStrings([snapshot.element.src, ...snapshot.element.sources]).map(redactUrl),
        poster: redactUrl(snapshot.element.poster),
        firstSeenAt: snapshot.element.firstSeenAt,
        lastActivityAt: snapshot.element.lastActivityAt,
        srcChangedAt: snapshot.element.srcChangedAt,
        srcHistoryCount: snapshot.element.srcHistory.length
      },
      container: {
        mediaIndex: snapshot.container.mediaIndex,
        mediaCount: snapshot.container.mediaCount,
        posterUrls: (snapshot.container.posterUrls || []).map(redactUrl),
        identityContainerTag: snapshot.container.identityContainerTag
      },
      identityEvidence: snapshot.identityEvidence.map((e) => ({
        id: e.id, kind: e.kind, source: e.source, confidence: e.confidence,
        mediaIndex: e.mediaIndex, mediaCount: e.mediaCount, redactedHref: e.redactedHref
      })),
      selected: selected ? {
        platform: selected.platform,
        canonicalMediaKey: selected.canonicalMediaKey,
        mediaId: selected.mediaId,
        postId: selected.postId,
        identityId: selected.identityId,
        assetId: selected.assetId,
        identitySource: selected.identitySource,
        sourcePath: selected.sourcePath,
        candidateSource: selected.candidateSource,
        candidateSources: selected.candidateSources,
        url: redactUrl(selected.url),
        urlCanonical: normalizeUrl(selected.url).canonical,
        variantKeys: (selected.variants || []).map((v) => normalizeUrl(v.url).canonical),
        quality: selected.quality,
        duration: selected.duration,
        width: selected.width,
        height: selected.height
      } : null,
      confidence: result.confidence || CONFIDENCE.LOW,
      score: result.score || 0,
      status: result.status || STATUS.UNRESOLVED,
      diagnostics: result.diagnostics || null
    };
    return Object.freeze(deepFreezeClone(safe));
  }

  function deepFreezeClone(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return Object.freeze(value.map(deepFreezeClone));
    const out = {};
    for (const key of Object.keys(value)) out[key] = deepFreezeClone(value[key]);
    return Object.freeze(out);
  }

  function stableIdentityKey(item) {
    if (!item) return '';
    return safeString(item.canonicalMediaKey) ||
      canonicalMediaKey(item.platform, {
        mediaId: item.mediaId,
        assetId: item.assetId,
        identityId: item.identityId,
        url: item.url,
        variants: item.variants
      }) || '';
  }

  function isSameMediaIdentity(a, b) {
    if (!a || !b) return false;
    const pa = safeString(a.platform);
    const pb = safeString(b.platform);
    if (pa && pb && pa !== 'unknown' && pb !== 'unknown' && pa !== pb) return false;

    const aMedia = safeString(a.mediaId);
    const bMedia = safeString(b.mediaId);
    if (aMedia && bMedia) return aMedia === bMedia;
    if (aMedia && !bMedia) {
      // b may carry mediaId implicitly in assetId for some extractors
      if (safeString(b.assetId) === aMedia) return true;
    }
    if (!aMedia && bMedia) {
      if (safeString(a.assetId) === bMedia) return true;
    }

    const aKey = safeString(a.canonicalMediaKey) || stableIdentityKey(a);
    const bKey = safeString(b.canonicalMediaKey) || stableIdentityKey(b);
    if (aKey && bKey && aKey === bKey) return true;

    const aAsset = safeString(a.assetId);
    const bAsset = safeString(b.assetId);
    if (aAsset && bAsset && aAsset === bAsset) return true;

    // Compare canonical URL sets across variants
    const aUrls = candidateUrlCanonicalSet({
      url: a.url || a.videoUrl,
      variants: a.variants,
      audioUrl: a.audioUrl,
      dashUrl: a.dashUrl
    });
    const bUrls = candidateUrlCanonicalSet({
      url: b.url || b.videoUrl,
      variants: b.variants,
      audioUrl: b.audioUrl,
      dashUrl: b.dashUrl
    });
    for (const k of aUrls) if (bUrls.has(k)) return true;

    // Same post/identity + compatible metadata only when neither has a conflicting mediaId.
    if (!aMedia && !bMedia) {
      const aId = safeString(a.identityId);
      const bId = safeString(b.identityId);
      const aPost = safeString(a.postId);
      const bPost = safeString(b.postId);
      const samePost = (aPost && bPost && aPost === bPost) || (aId && bId && aId === bId);
      if (samePost) {
        const aDur = toNumberOrNull(a.duration);
        const bDur = toNumberOrNull(b.duration);
        if (aDur != null && bDur != null) {
          const tol = Math.max(0.75, Math.max(aDur, bDur) * 0.08);
          return Math.abs(aDur - bDur) <= tol;
        }
      }
    }
    return false;
  }

  // Pin check used by refresh/re-resolution: enrich only when provably the same media identity.
  function validatePinnedIdentity(pinned, fresh) {
    if (!pinned || !fresh) {
      return { matches: false, conflict: true, reason: 'missing_pinned_or_fresh_item', compared: {} };
    }
    const same = isSameMediaIdentity(pinned, fresh);
    const pinnedKey = stableIdentityKey(pinned);
    const freshKey = stableIdentityKey(fresh);
    return {
      matches: same,
      conflict: !same,
      reason: same ? 'same_identity' : 'refreshed_candidate_does_not_match_pinned_identity',
      compared: {
        pinnedKey,
        freshKey,
        pinnedMediaId: pinned.mediaId || null,
        freshMediaId: fresh.mediaId || null,
        pinnedIdentityId: pinned.identityId || null,
        freshIdentityId: fresh.identityId || null,
        pinnedAssetId: pinned.assetId || null,
        freshAssetId: fresh.assetId || null
      }
    };
  }

  return {
    STATUS,
    CONFIDENCE,
    RULES,
    nowMs,
    normalizeUrl,
    redactUrl,
    normalizePageKey,
    canonicalMediaKey,
    normalizeCandidate,
    sameLogicalMedia,
    mergeExtractorCandidates,
    normalizeSnapshot,
    resolve,
    buildSelectionSnapshot,
    stableIdentityKey,
    isSameMediaIdentity,
    validatePinnedIdentity,
    stripCandidate
  };
});
