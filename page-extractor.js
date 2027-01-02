// ============================================
// MAIN-WORLD SITE EXTRACTOR
// Supports Instagram, Facebook, Threads, TikTok, X/Twitter, Reddit, Pinterest, LinkedIn.
// Non-blocking fetch/XHR response indexer + embedded JSON scanner + page-context fetch bridge.
// ============================================
(function () {
  if (window.__MC_PAGE_EXTRACTOR_LOADED__) return;
  window.__MC_PAGE_EXTRACTOR_LOADED__ = true;

  const U = window.MediaCollectorUtils || {};
  const R = window.MediaCollectorIdentityResolver || null;
  const host = location.hostname.toLowerCase();

  function domainIs(d) {
    return host === d || host.endsWith('.' + d);
  }

  let PLATFORM = null;
  if (domainIs('instagram.com')) PLATFORM = 'instagram';
  else if (domainIs('facebook.com')) PLATFORM = 'facebook';
  else if (domainIs('threads.net') || domainIs('threads.com')) PLATFORM = 'threads';
  else if (domainIs('tiktok.com')) PLATFORM = 'tiktok';
  else if (domainIs('x.com') || domainIs('twitter.com')) PLATFORM = 'x';
  else if (domainIs('reddit.com')) PLATFORM = 'reddit';
  else if (domainIs('pinterest.com') || domainIs('pin.it')) PLATFORM = 'pinterest';
  else if (domainIs('linkedin.com')) PLATFORM = 'linkedin';

  const IS_META = PLATFORM === 'instagram' || PLATFORM === 'facebook' || PLATFORM === 'threads';
  const mediaIndex = new Map(); // `${platform}:${key}` -> [record, ...]

  function nowMs() { return Date.now(); }

  function normalizeKeyValue(v) {
    return String(v == null ? '' : v).trim();
  }

  function putRecord(keys, record) {
    if (!record || !record.url) return;
    record.platform = record.platform || PLATFORM;
    record.type = 'video';
    record.extractedBy = record.extractedBy || 'page-data';
    record.uid = record.uid || `${record.platform}|${record.mediaId || record.assetId || record.identityId || record.url}|${record.streamType || 'progressive'}`;
    if (!record.hasAudio) record.hasAudio = record.hasAudio === false ? false : Boolean(record.hasAudio);
    if (record.expiresAt == null && U.parseExpiryFromUrl) {
      record.expiresAt = U.parseExpiryFromUrl(record.url) || (record.audioUrl ? U.parseExpiryFromUrl(record.audioUrl) : null) || null;
    }
    record.indexedAt = nowMs();

    const flatKeys = [];
    for (const k of keys.flat(4)) {
      if (k == null) continue;
      const val = normalizeKeyValue(k);
      if (!val) continue;
      flatKeys.push(`${record.platform}:${val}`);
    }
    for (const fullKey of new Set(flatKeys)) {
      const arr = mediaIndex.get(fullKey) || [];
      const existingIdx = arr.findIndex((r) => r.uid === record.uid);
      if (existingIdx >= 0) {
        // Prefer a fresh record with a different URL (re-resolved signed URL), otherwise keep richer one.
        const prev = arr[existingIdx];
        const isRefresh = record.indexedAt && (!prev.indexedAt || record.indexedAt >= prev.indexedAt);
        if (isRefresh || (record.variants && record.variants.length >= (prev.variants ? prev.variants.length : 0))) {
          arr.splice(existingIdx, 1);
          arr.unshift(record);
        }
      } else {
        arr.unshift(record);
      }
      if (arr.length > 25) arr.length = 25;
      mediaIndex.set(fullKey, arr);
    }
  }

  function shortcodeToMediaId(code) {
    if (!code || typeof code !== 'string') return null;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let id = 0n;
    for (let i = 0; i < code.length; i++) {
      const idx = alphabet.indexOf(code[i]);
      if (idx === -1) return null;
      id = id * 64n + BigInt(idx);
    }
    return id.toString();
  }

  function numOrNull(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function stableHash(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function normalizeDuration(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n > 600 ? n / 1000 : n;
  }

  function dedupeVariants(variants) {
    const out = [];
    const seen = new Set();
    for (const v of variants || []) {
      if (!v || !v.url) continue;
      const sig = `${v.url}|${v.streamType || ''}|${v.audioUrl || ''}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(v);
    }
    return out;
  }

  function pickDefaultVariant(variants) {
    if (!variants || variants.length === 0) return null;
    const progressive = variants.filter((v) => (v.streamType || 'progressive') !== 'hls' && !v.isDash);
    const pool = progressive.length ? progressive : variants;
    return [...pool].sort((a, b) =>
      (b.height || 0) - (a.height || 0) ||
      (b.width || 0) - (a.width || 0) ||
      (b.bitrate || 0) - (a.bitrate || 0)
    )[0];
  }

  function finalizeRecord(base, variants) {
    const cleanVariants = dedupeVariants(variants);
    if (cleanVariants.length === 0) return null;
    let def = null;
    if (base.preferHls) {
      const hls = cleanVariants.filter((v) => v.streamType === 'hls');
      def = hls.length ? [...hls].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] : pickDefaultVariant(cleanVariants);
    } else {
      def = pickDefaultVariant(cleanVariants);
    }
    if (!def) return null;
    return {
      ...base,
      url: def.url,
      videoUrl: def.url,
      audioUrl: def.audioUrl || base.audioUrl || null,
      streamType: def.streamType || base.streamType || 'progressive',
      isDash: def.isDash != null ? Boolean(def.isDash) : Boolean(base.isDash),
      hasAudio: def.hasAudio != null ? Boolean(def.hasAudio) : (base.hasAudio !== false),
      quality: def.quality || def.label || base.quality || null,
      width: def.width || base.width || null,
      height: def.height || base.height || null,
      variants: cleanVariants,
      extractedBy: base.extractedBy || 'page-data'
    };
  }

  function parseMetaDash(xmlStr, baseUrl) {
    if (!xmlStr || typeof xmlStr !== 'string' || !xmlStr.includes('<MPD')) return null;
    try {
      const parsed = U.parseDashManifest(xmlStr, baseUrl || location.href);
      if (!parsed || parsed.drm) return null;
      const videoVariants = (parsed.video || []).map((rep) => {
        let url = rep.url || null;
        if (!url && rep.baseUrl) url = rep.baseUrl;
        if (!url) return null;
        const label = rep.height ? `${rep.height}p` : (rep.bandwidth ? `${Math.round(rep.bandwidth / 1000)}k` : 'DASH');
        return { url, label, width: rep.width || null, height: rep.height || null, bandwidth: rep.bandwidth || 0 };
      }).filter(Boolean);
      if (videoVariants.length === 0) return null;
      videoVariants.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0) || (a.url < b.url ? -1 : 1));
      const audioRep = (parsed.audio || [])[0] || null;
      let audioUrl = null;
      if (audioRep) audioUrl = audioRep.url || audioRep.baseUrl || null;
      return {
        videoVariants,
        audioUrl,
        duration: parsed.duration || null
      };
    } catch {
      return null;
    }
  }

  // ---------- Meta (Instagram / Facebook / Threads) ----------

  function buildMetaIgThreadsRecord(obj, ctx) {
    const code = obj.code || obj.shortcode || ctx.code || null;
    const pk = obj.pk != null ? obj.pk : (obj.id != null ? obj.id : ctx.pk);
    if (!code && !pk) return null;

    const videoVersions = Array.isArray(obj.video_versions) ? obj.video_versions : null;
    const dashManifest = obj.video_dash_manifest || obj.dash_manifest || null;
    if ((!videoVersions || videoVersions.length === 0) && !dashManifest) return null;

    const variants = [];
    if (videoVersions && videoVersions.length > 0) {
      const sorted = [...videoVersions]
        .filter((v) => v && v.url)
        .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.width || 0) - (a.width || 0) || (b.bitrate || 0) - (a.bitrate || 0));
      for (const v of sorted) {
        const label = v.height ? `${v.height}p` : 'MP4';
        variants.push({
          url: v.url,
          label,
          height: v.height || null,
          width: v.width || null,
          bitrate: v.bitrate || 0,
          streamType: 'progressive',
          isDash: false,
          hasAudio: true,
          audioUrl: null,
          quality: label
        });
      }
    }

    let dashDuration = null;
    if (typeof dashManifest === 'string' && dashManifest.includes('<MPD')) {
      const parsed = parseMetaDash(dashManifest, location.href);
      if (parsed && parsed.videoVariants.length > 0) {
        const top = parsed.videoVariants[0];
        const hasDashAudio = Boolean(parsed.audioUrl);
        dashDuration = parsed.duration;
        // DASH alternative: only offer if it is higher quality than progressive or no progressive exists.
        const progTop = variants.length ? [...variants].sort((a, b) => (b.height || 0) - (a.height || 0))[0] : null;
        if (!progTop || (top.height || 0) > (progTop.height || 0)) {
          const label = `${top.label}${hasDashAudio ? '' : ' (video only)'}`;
          variants.push({
            url: top.url,
            label,
            height: top.height || null,
            width: top.width || null,
            bitrate: top.bandwidth || 0,
            streamType: hasDashAudio ? 'separate' : 'progressive',
            isDash: true,
            hasAudio: hasDashAudio,
            audioUrl: parsed.audioUrl || null,
            quality: top.label
          });
        }
      }
    }

    if (variants.length === 0) return null;

    const poster = obj.image_versions2?.candidates?.[0]?.url ||
      obj.display_url || obj.thumbnail_url || ctx.poster || null;
    const duration = normalizeDuration(obj.video_duration || obj.duration || dashDuration) || dashDuration || null;
    const topProg = variants.find((v) => !v.isDash) || variants[0];
    const identityId = code || pk || ctx.parentCode || null;
    const assetId = ctx.carouselChildKey || (code ? String(code) : String(pk));
    const mediaId = ctx.carouselMediaId != null ? String(ctx.carouselMediaId) : (pk != null ? String(pk) : (code ? String(code) : null));
    const postId = ctx.parentCode ? String(ctx.parentCode) : (code ? String(code) : (pk != null ? String(pk) : null));
    let permalink = obj.permalink || ctx.permalink || null;
    if (!permalink && code) {
      if (PLATFORM === 'instagram') permalink = `https://www.instagram.com/reel/${code}/`;
      else if (PLATFORM === 'threads') permalink = `https://www.threads.net/post/${code}`;
    }

    return finalizeRecord({
      platform: PLATFORM,
      assetId: String(assetId),
      identityId: identityId != null ? String(identityId) : null,
      postId,
      mediaId,
      code: code || null,
      pk: pk != null ? String(pk) : null,
      poster,
      duration,
      width: topProg.width || null,
      height: topProg.height || null,
      quality: topProg.label || null,
      source: location.hostname,
      identitySource: ctx.identitySource || null,
      permalink,
      isProgressive: variants.some((v) => !v.isDash),
      extractedBy: PLATFORM === 'threads' ? 'threads-page-json' : 'ig-page-json',
      requiresPageContext: false
    }, variants);
  }

  function extractMetaObject(obj, ctx) {
    if (PLATFORM === 'facebook') return extractFacebookObject(obj, ctx);

    const isIgLike = (obj && typeof obj === 'object') &&
      (Array.isArray(obj.video_versions) || typeof obj.video_dash_manifest === 'string' ||
       typeof obj.dash_manifest === 'string' || Array.isArray(obj.carousel_media));
    if (!isIgLike) return ctx;

    const code = obj.code || obj.shortcode || null;
    const pk = obj.pk != null ? obj.pk : (obj.id != null ? obj.id : null);
    const permalink = obj.permalink || ctx.permalink || null;

    // Carousel children: index each child separately and under parent code with unique assetIds.
    if (Array.isArray(obj.carousel_media) && obj.carousel_media.length > 0) {
      obj.carousel_media.forEach((child, idx) => {
        if (!child || typeof child !== 'object') return;
        if (!Array.isArray(child.video_versions) && !child.video_dash_manifest && !child.dash_manifest) return;
        const childCode = child.code || code;
        const childPk = child.pk != null ? child.pk : (child.id != null ? child.id : `${childCode || pk || 'carousel'}#${idx}`);
        const rec = buildMetaIgThreadsRecord(child, {
          code: childCode,
          pk: childPk,
          parentCode: code,
          carouselChildKey: `${childCode || code || pk || 'carousel'}_${childPk || idx}`,
          carouselMediaId: String(childPk || `${childCode || code || 'carousel'}#${idx}`),
          permalink,
          poster: obj.image_versions2?.candidates?.[0]?.url || null
        });
        if (rec) {
          rec.carouselIndex = idx;
          putRecord([childCode, childPk, child.id, child.code, code, pk], rec);
        }
      });
    }

    if (Array.isArray(obj.video_versions) || typeof obj.video_dash_manifest === 'string' || typeof obj.dash_manifest === 'string') {
      const rec = buildMetaIgThreadsRecord(obj, { code, pk, permalink });
      if (rec) {
        const numeric = code ? shortcodeToMediaId(code) : null;
        putRecord([code, pk, obj.id, numeric], rec);
      }
    }

    return { ...ctx, code, pk, permalink };
  }

  function extractFacebookObject(obj, ctx) {
    if (!obj || typeof obj !== 'object') return ctx;

    // Follow context ids for nested videoDeliveryResponseFragment / media objects
    const nextCtx = { ...ctx };
    if (obj.video_id != null) nextCtx.videoId = String(obj.video_id);
    if (obj.post_id != null) nextCtx.postId = String(obj.post_id);
    if (obj.story_id != null) nextCtx.storyId = String(obj.story_id);
    if (obj.creation_story?.id != null) nextCtx.storyId = String(obj.creation_story.id);
    if (obj.id != null && (obj.playable_url || obj.browser_native_hd_url || obj.playable_url_quality_hd || obj.videoDeliveryResponseFragment)) {
      nextCtx.videoId = nextCtx.videoId || String(obj.id);
    }

    const frag = obj.videoDeliveryResponseFragment?.videoDeliveryResponseResult;
    const progUrls = obj.progressive_urls || frag?.progressive_urls || [];
    const hdUrl = obj.browser_native_hd_url || obj.playable_url_quality_hd || frag?.browser_native_hd_url || frag?.playable_url_quality_hd;
    const sdUrl = obj.browser_native_sd_url || obj.playable_url || frag?.browser_native_sd_url || frag?.playable_url;
    const dashManifest = obj.dash_manifest || obj.dash_manifest_xml_string || frag?.dash_manifest_xml_string || frag?.dash_manifest;
    const hasAny = (Array.isArray(progUrls) && progUrls.length > 0) || hdUrl || sdUrl || (typeof dashManifest === 'string' && dashManifest.includes('<MPD'));
    if (!hasAny) return nextCtx;

    const id = obj.video_id != null ? obj.video_id : (obj.id != null ? obj.id :
      (obj.legacy_id != null ? obj.legacy_id : (obj.post_id != null ? obj.post_id :
        (obj.story_id != null ? obj.story_id : nextCtx.videoId))));
    if (id == null) return nextCtx;

    const variants = [];
    if (Array.isArray(progUrls)) {
      for (const p of progUrls) {
        if (!p || !p.progressive_url) continue;
        const q = String(p.metadata?.quality || p.quality || '').toUpperCase();
        let h = numOrNull(p.metadata?.height || p.height);
        if (!h) h = q === 'HD' ? 720 : (q === 'SD' ? 360 : null);
        const label = q || (h ? `${h}p` : 'MP4');
        variants.push({
          url: p.progressive_url,
          label,
          height: h,
          width: numOrNull(p.metadata?.width || p.width),
          streamType: 'progressive',
          isDash: false,
          hasAudio: true,
          audioUrl: null,
          quality: label
        });
      }
    }
    if (hdUrl) variants.push({ url: hdUrl, label: 'HD', height: 720, streamType: 'progressive', isDash: false, hasAudio: true, audioUrl: null, quality: 'HD' });
    if (sdUrl) variants.push({ url: sdUrl, label: 'SD', height: 360, streamType: 'progressive', isDash: false, hasAudio: true, audioUrl: null, quality: 'SD' });

    let dashDuration = null;
    if (typeof dashManifest === 'string' && dashManifest.includes('<MPD')) {
      const parsed = parseMetaDash(dashManifest, location.href);
      if (parsed && parsed.videoVariants.length > 0) {
        const top = parsed.videoVariants[0];
        const hasDashAudio = Boolean(parsed.audioUrl);
        dashDuration = parsed.duration;
        const progTop = variants.length ? [...variants].sort((a, b) => (b.height || 0) - (a.height || 0))[0] : null;
        if (!progTop || (top.height || 0) > (progTop.height || 0)) {
          const label = `${top.label}${hasDashAudio ? '' : ' (video only)'}`;
          variants.push({
            url: top.url,
            label,
            height: top.height || null,
            width: top.width || null,
            bitrate: top.bandwidth || 0,
            streamType: hasDashAudio ? 'separate' : 'progressive',
            isDash: true,
            hasAudio: hasDashAudio,
            audioUrl: parsed.audioUrl || null,
            quality: top.label
          });
        }
      }
    }
    if (variants.length === 0) return nextCtx;

    const poster = obj.preferred_thumbnail?.image?.uri || obj.thumbnailImage?.uri || obj.picture || null;
    const duration = normalizeDuration(obj.playable_duration_in_ms ? obj.playable_duration_in_ms : obj.duration) || dashDuration || null;
    const rec = finalizeRecord({
      platform: 'facebook',
      assetId: String(id),
      identityId: String(id),
      postId: obj.post_id != null ? String(obj.post_id) :
        (obj.story_id != null ? String(obj.story_id) :
          (obj.creation_story?.id != null ? String(obj.creation_story.id) :
            (nextCtx.postId || nextCtx.storyId || null))),
      mediaId: obj.video_id != null ? String(obj.video_id) :
        (obj.id != null && (obj.playable_url || obj.browser_native_hd_url || obj.playable_url_quality_hd || obj.videoDeliveryResponseFragment) ? String(obj.id) : String(id)),
      poster,
      duration,
      quality: variants[0].label || null,
      width: variants[0].width || null,
      height: variants[0].height || null,
      source: location.hostname,
      permalink: obj.permalink_url || null,
      extractedBy: 'fb-page-json',
      requiresPageContext: false
    }, variants);

    if (rec) {
      const keys = [
        id, obj.video_id, obj.legacy_id, obj.post_id, obj.story_id,
        obj.creation_story?.id, obj.creation_story?.post_id,
        nextCtx.postId, nextCtx.videoId, nextCtx.storyId
      ];
      putRecord(keys, rec);
    }
    return nextCtx;
  }

  // ---------- TikTok ----------

  function tiktokUrlFrom(v) {
    if (!v) return null;
    if (typeof v === 'string') return v.startsWith('http') ? v : null;
    if (Array.isArray(v)) {
      for (const x of v) { const u = tiktokUrlFrom(x); if (u) return u; }
      return null;
    }
    if (typeof v === 'object') {
      const list = v.UrlList || v.url_list || v.urlList || v.url || v.src;
      if (list) return tiktokUrlFrom(list);
    }
    return null;
  }

  function buildTikTokRecord(obj, ctx) {
    if (!obj || typeof obj !== 'object') return null;
    const v = obj.video && typeof obj.video === 'object' ? obj.video : null;
    if (!v) return null;
    if (!v.playAddr && !v.downloadAddr && !v.bitrateInfo && !v.bit_rate && !v.playAddrH265 && !v.downloadAddr) return null;

    const id = obj.id || obj.awemeId || obj.itemId || obj.videoId || ctx.id;
    if (!id) return null;

    const urls = [];
    const add = (url, label, height, width, bitrate) => {
      if (!url || typeof url !== 'string' || !url.startsWith('http')) return;
      urls.push({
        url,
        label: label || (height ? `${height}p` : 'MP4'),
        height: height || null,
        width: width || null,
        bitrate: bitrate || 0,
        streamType: 'progressive',
        isDash: false,
        hasAudio: true,
        audioUrl: null,
        quality: label || (height ? `${height}p` : 'MP4')
      });
    };

    const ladder = Array.isArray(v.bitrateInfo) ? v.bitrateInfo : (Array.isArray(v.bit_rate) ? v.bit_rate : []);
    for (const entry of ladder) {
      if (!entry || typeof entry !== 'object') continue;
      const play = entry.PlayAddr || entry.playAddr || entry.play_addr || entry;
      const url = tiktokUrlFrom(play);
      if (!url) continue;
      const gear = String(entry.GearName || entry.gearName || entry.QualityType || '');
      let height = numOrNull(entry.Height || entry.height || play?.Height || play?.height);
      if (!height) {
        const m = gear.match(/(\d{3,4})p?/i) || gear.match(/_(\d{3,4})_/);
        if (m) height = parseInt(m[1], 10);
      }
      const width = numOrNull(entry.Width || entry.width || play?.Width || play?.width);
      const label = height ? `${height}p` : (gear || 'MP4');
      add(url, label, height, width, Number(entry.Bitrate || entry.bitrate || 0));
    }

    // playAddr / downloadAddr are quoted/watermarked fallbacks; add them after the bitrate ladder
    const hasLadder = urls.length > 0;
    const playUrl = tiktokUrlFrom(v.playAddr) || tiktokUrlFrom(v.playAddrH265);
    const downloadUrl = tiktokUrlFrom(v.downloadAddr);
    const vidH = numOrNull(v.height);
    const vidW = numOrNull(v.width);
    add(playUrl, hasLadder ? 'playAddr' : (vidH ? `${vidH}p` : 'MP4'), hasLadder ? null : vidH, hasLadder ? null : vidW, 0);
    add(downloadUrl, hasLadder ? 'downloadAddr' : (vidH ? `${vidH}p download` : 'MP4'), hasLadder ? null : vidH, hasLadder ? null : vidW, 0);

    const variants = dedupeVariants(urls).sort((a, b) =>
      (b.height || 0) - (a.height || 0) ||
      (b.bitrate || 0) - (a.bitrate || 0)
    );
    if (variants.length === 0) return null;

    const poster = v.cover || v.originCover || v.coverUrl || v.dynamicCover || null;
    const duration = normalizeDuration(v.duration || obj.duration);
    const author = obj.author?.uniqueId || obj.author?.unique_id || obj.author?.nickname || null;
    const permalink = author ? `https://www.tiktok.com/@${author}/video/${id}` : (location.pathname.includes(String(id)) ? location.href : null);
    const rec = finalizeRecord({
      platform: 'tiktok',
      assetId: String(id),
      identityId: String(id),
      postId: String(id),
      mediaId: String(id),
      poster,
      duration,
      width: variants[0].width || vidW,
      height: variants[0].height || vidH,
      quality: variants[0].label,
      source: location.hostname,
      permalink,
      requiresPageContext: true,
      extractedBy: 'tiktok-page-data'
    }, variants);
    if (rec) putRecord([id, obj.awemeId, obj.itemId, obj.videoId], rec);
    return rec;
  }

  // ---------- X / Twitter ----------

  function buildXMediaRecord(media, tweetId, mediaIndex) {
    if (!media || !media.video_info || !Array.isArray(media.video_info.variants)) return null;
    const all = media.video_info.variants.filter((v) => v && typeof v.url === 'string');
    if (all.length === 0) return null;

    const m3u8s = all.filter((v) => /mpegurl/i.test(v.content_type || '') || /\.m3u8(\?|$)/i.test(v.url));
    const mp4s = all.filter((v) => /video\/mp4/i.test(v.content_type || '') || /\.mp4(\?|$)/i.test(v.url));

    const variants = [];
    for (const v of m3u8s) {
      variants.push({
        url: v.url,
        label: v.bitrate ? `HLS ${Math.round(v.bitrate / 1000)}k` : 'HLS',
        bitrate: Number(v.bitrate || 0),
        streamType: 'hls',
        isDash: false,
        hasAudio: true,
        audioUrl: null,
        quality: 'HLS'
      });
    }
    for (const v of mp4s) {
      variants.push({
        url: v.url,
        label: v.bitrate ? `MP4 ${Math.round(v.bitrate / 1000)}k` : 'MP4',
        bitrate: Number(v.bitrate || 0),
        streamType: 'progressive',
        isDash: false,
        hasAudio: true,
        audioUrl: null,
        quality: 'MP4'
      });
    }
    if (variants.length === 0) return null;

    // Prefer HLS master when available (X serves adaptive HLS; pipeline parses master/audio/ignores I-frame).
    variants.sort((a, b) => {
      const aHls = a.streamType === 'hls' ? 1 : 0;
      const bHls = b.streamType === 'hls' ? 1 : 0;
      return (bHls - aHls) || ((b.bitrate || 0) - (a.bitrate || 0));
    });

    const orig = media.original_info || {};
    const height = numOrNull(orig.height) || null;
    const width = numOrNull(orig.width) || null;
    const mediaId = media.id_str || media.media_key ||
      (media.media_url_https ? 'm_' + stableHash(media.media_url_https) : '') ||
      ('u_' + stableHash(all[0].url));
    const assetId = `${tweetId || 'x'}_${mediaId}`;
    const rec = finalizeRecord({
      platform: 'x',
      preferHls: true,
      assetId,
      identityId: tweetId ? String(tweetId) : null,
      postId: tweetId ? String(tweetId) : null,
      mediaId: mediaId ? String(mediaId) : null,
      mediaIndex: mediaIndex != null ? mediaIndex : null,
      poster: media.media_url_https || media.media_url || null,
      duration: normalizeDuration(media.video_info.duration_millis),
      width,
      height,
      quality: height ? `${height}p` : 'HLS',
      source: location.hostname,
      permalink: tweetId ? `https://x.com/i/status/${tweetId}` : null,
      extractedBy: 'x-graphql-index',
      requiresPageContext: false
    }, variants);
    if (rec) putRecord([tweetId, mediaId, media.id_str], rec);
    return rec;
  }

  function extractXObject(obj, ctx) {
    if (!obj || typeof obj !== 'object') return ctx;
    const nextCtx = { ...ctx };
    const possibleTweetId = obj.rest_id || obj.id_str ||
      (obj.legacy && (obj.legacy.id_str || obj.legacy.id)) ||
      (obj.tweet && obj.tweet.rest_id);
    if (possibleTweetId && (
      obj.video_info || obj.extended_entities || obj.entities || obj.full_text ||
      (obj.legacy && (obj.legacy.extended_entities || obj.legacy.entities || obj.legacy.full_text || obj.legacy.id_str))
    )) {
      nextCtx.tweetId = String(possibleTweetId);
    }
    if (obj.video_info && Array.isArray(obj.video_info.variants) && nextCtx.tweetId) {
      buildXMediaRecord(obj, nextCtx.tweetId, null);
    }
    const mediaLists = [
      obj.extended_entities?.media,
      obj.entities?.media,
      obj.legacy?.extended_entities?.media,
      obj.legacy?.entities?.media,
      obj.media
    ];
    for (const list of mediaLists) {
      if (!Array.isArray(list)) continue;
      list.forEach((media, idx) => {
        if (media && media.video_info && nextCtx.tweetId) buildXMediaRecord(media, nextCtx.tweetId, idx);
      });
    }
    return nextCtx;
  }

  // ---------- Reddit ----------

  function cleanRedditId(raw) {
    if (raw == null) return null;
    const s = String(raw).trim();
    if (!s) return null;
    const m = s.match(/^(?:t3_)?([a-z0-9]+)$/i);
    return m ? m[1] : s;
  }

  function redditVideoOf(obj) {
    if (!obj || typeof obj !== 'object') return null;
    return obj.secure_media?.reddit_video || obj.media?.reddit_video ||
      (obj.fallback_url ? obj : null);
  }

  function findRedditCrosspostMedia(post) {
    let cur = post;
    for (let depth = 0; depth < 4 && cur; depth++) {
      const rv = redditVideoOf(cur);
      if (rv) return { mediaPost: cur, rv, crosspost: depth > 0 };
      const list = cur.crosspost_parent_list;
      if (!Array.isArray(list) || list.length === 0) break;
      cur = list.find((p) => redditVideoOf(p)) || list[0];
    }
    return null;
  }

  function redditMediaIdFromRv(rv, fallbackId) {
    try {
      const s = String(rv.fallback_url || '');
      const m = s.match(/v\.redd\.it\/([^/?#]+)/i) || s.match(/\/\/([^/]+)\/([^/?#]+)\/DASH_/i);
      if (m && m[1] && !String(m[1]).includes('.')) return m[1];
      if (m && m[2]) return m[2];
      const dash = String(rv.dash_url || '').match(/v\.redd\.it\/([^/?#]+)/i);
      if (dash) return dash[1];
    } catch {}
    return fallbackId != null ? String(fallbackId) : null;
  }

  function buildRedditRecord(rv, post, outerId) {
    if (!rv || !rv.fallback_url) return null;
    const hasAudio = rv.has_audio === true;
    const width = numOrNull(rv.width);
    const height = numOrNull(rv.height);
    const duration = normalizeDuration(rv.duration);
    const poster = rv.thumbnail_url || post?.preview?.images?.[0]?.source?.url || post?.thumbnail || null;
    const permalink = post?.permalink ? new URL(post.permalink, 'https://www.reddit.com').href : null;
    const mediaId = redditMediaIdFromRv(rv, outerId);

    if (hasAudio === false) {
      const label = height ? `${height}p` : 'MP4';
      const variant = {
        url: rv.fallback_url,
        label,
        height,
        width,
        streamType: 'progressive',
        isDash: false,
        hasAudio: false,
        audioUrl: null,
        quality: label
      };
      const rec = finalizeRecord({
        platform: 'reddit',
        assetId: String(outerId),
        identityId: String(outerId),
        postId: String(outerId),
        mediaId,
        poster,
        duration,
        width,
        height,
        quality: label,
        source: location.hostname,
        permalink,
        dashUrl: rv.dash_url || null,
        silent: true,
        extractedBy: 'reddit-json',
        requiresPageContext: false
      }, [variant]);
      if (rec) {
        rec.hasAudio = false;
        rec.isDash = false;
        rec.streamType = 'progressive';
      }
      return rec;
    }

    // has_audio === true: audio lives on a separate track. Prefer DASH manifest resolution.
    if (rv.dash_url) {
      const rec = finalizeRecord({
        platform: 'reddit',
        assetId: String(outerId),
        identityId: String(outerId),
        postId: String(outerId),
        mediaId,
        poster,
        duration,
        width,
        height,
        quality: height ? `${height}p DASH` : 'DASH',
        source: location.hostname,
        permalink,
        dashUrl: rv.dash_url,
        isDash: true,
        hasAudio: true,
        extractedBy: 'reddit-json',
        requiresPageContext: false
      }, [{
        url: rv.dash_url,
        label: height ? `${height}p DASH` : 'DASH',
        height,
        width,
        streamType: 'dash',
        isDash: true,
        hasAudio: true,
        audioUrl: null,
        quality: 'DASH'
      }]);
      return rec;
    }

    if (rv.hls_url) {
      const rec = finalizeRecord({
        platform: 'reddit',
        assetId: String(outerId),
        identityId: String(outerId),
        postId: String(outerId),
        mediaId,
        poster,
        duration,
        width,
        height,
        quality: height ? `${height}p HLS` : 'HLS',
        source: location.hostname,
        permalink,
        isDash: false,
        hasAudio: true,
        extractedBy: 'reddit-json',
        requiresPageContext: false
      }, [{
        url: rv.hls_url,
        label: 'HLS',
        height,
        width,
        streamType: 'hls',
        isDash: false,
        hasAudio: true,
        audioUrl: null,
        quality: 'HLS'
      }]);
      return rec;
    }

    // Last resort: derive the standard Reddit DASH audio candidate next to fallback_url.
    let audioCandidate = null;
    try {
      const u = new URL(rv.fallback_url);
      u.pathname = u.pathname.replace(/[^/]+$/, 'DASH_AUDIO_128.mp4');
      u.search = '';
      audioCandidate = u.href;
    } catch {}
    const label = height ? `${height}p` : 'MP4';
    return finalizeRecord({
      platform: 'reddit',
      assetId: String(outerId),
      identityId: String(outerId),
      postId: String(outerId),
      mediaId,
      poster,
      duration,
      width,
      height,
      quality: label,
      source: location.hostname,
      permalink,
      isDash: true,
      hasAudio: true,
      extractedBy: 'reddit-json',
      requiresPageContext: false
    }, [{
      url: rv.fallback_url,
      label,
      height,
      width,
      streamType: 'separate',
      isDash: true,
      hasAudio: true,
      audioUrl: audioCandidate,
      quality: label
    }]);
  }

  function extractRedditObject(obj, ctx) {
    if (!obj || typeof obj !== 'object') return ctx;
    const nextCtx = { ...ctx };
    const looksLikePost = obj.secure_media || obj.media || obj.crosspost_parent_list ||
      (obj.fallback_url && (obj.dash_url || obj.hls_url || obj.has_audio !== undefined));
    if (!looksLikePost) return nextCtx;

    const outerId = cleanRedditId(obj.name || obj.id || nextCtx.postId || ctx.postId);
    if (!outerId) return nextCtx;

    if (obj.fallback_url && (obj.dash_url || obj.hls_url || obj.has_audio !== undefined)) {
      // Directly a reddit_video object (probably nested); use current context id.
      const rec = buildRedditRecord(obj, null, outerId);
      if (rec) {
        putRecord([outerId, `t3_${outerId}`], rec);
      }
      return { ...nextCtx, postId: outerId };
    }

    const found = findRedditCrosspostMedia(obj);
    if (found) {
      const rec = buildRedditRecord(found.rv, found.mediaPost, outerId);
      if (rec) {
        const keys = [outerId, `t3_${outerId}`];
        const parentId = cleanRedditId(found.mediaPost.id || found.mediaPost.name);
        if (parentId) keys.push(parentId, `t3_${parentId}`);
        putRecord(keys, rec);
      }
    }
    return { ...nextCtx, postId: outerId };
  }

  // ---------- Pinterest ----------

  function buildPinterestRecord(obj, ctx) {
    if (!obj || typeof obj !== 'object') return null;
    const videoList = obj.videos?.video_list || obj.video_list || obj.story_pin_data?.attachment?.video_list;
    if (!videoList || typeof videoList !== 'object') return null;

    const id = obj.id || obj.entityId || obj.pin_id || ctx.pinId;
    if (!id) return null;

    const entries = Object.entries(videoList)
      .filter(([, v]) => v && typeof v === 'object' && (v.url || v.video_url))
      .map(([key, v]) => ({
        key,
        url: v.url || v.video_url,
        width: numOrNull(v.width),
        height: numOrNull(v.height),
        duration: normalizeDuration(v.duration),
        isHls: /hls/i.test(key) || /\.m3u8(\?|$)/i.test(v.url || v.video_url || '')
      }));

    if (entries.length === 0) return null;

    const progressive = entries.filter((e) => !e.isHls).sort((a, b) =>
      (b.height || 0) - (a.height || 0) ||
      (b.width || 0) - (a.width || 0) ||
      (b.key < a.key ? -1 : 1)
    );
    const hls = entries.filter((e) => e.isHls);

    const variants = [];
    for (const e of progressive) {
      const label = e.height ? `${e.height}p` : e.key;
      variants.push({
        url: e.url,
        label,
        width: e.width,
        height: e.height,
        streamType: 'progressive',
        isDash: false,
        hasAudio: true,
        audioUrl: null,
        quality: label
      });
    }
    if (variants.length === 0 && hls.length > 0) {
      // HLS is fallback only and goes through the generic HLS pipeline.
      for (const e of hls) {
        variants.push({
          url: e.url,
          label: 'HLS',
          width: e.width,
          height: e.height,
          streamType: 'hls',
          isDash: false,
          hasAudio: true,
          audioUrl: null,
          quality: 'HLS'
        });
      }
    }
    if (variants.length === 0) return null;

    const top = variants[0];
    const duration = entries.find((e) => e.duration)?.duration || null;
    const poster = obj.images?.['736x']?.url || obj.images?.orig?.url || obj.image || null;
    const rec = finalizeRecord({
      platform: 'pinterest',
      assetId: String(id),
      identityId: String(id),
      postId: String(id),
      mediaId: String(id),
      poster,
      duration,
      width: top.width,
      height: top.height,
      quality: top.label,
      source: location.hostname,
      permalink: `https://www.pinterest.com/pin/${id}/`,
      extractedBy: 'pinterest-page-json',
      requiresPageContext: false
    }, variants);
    if (rec) putRecord([id, obj.entityId], rec);
    return rec;
  }

  // ---------- LinkedIn ----------

  function extractM3u8Strings(obj, out, seen, depth) {
    if (!obj || depth > 14 || out.length > 20) return;
    if (typeof obj === 'string') {
      if (obj.includes('.m3u8')) {
        const matches = obj.match(/https?:\/\/[^\s"'<>\\]+?\.m3u8[^\s"'<>\\]*/gi);
        if (matches) matches.forEach((m) => out.push(m.replace(/\\u0026/gi, '&').replace(/&amp;/g, '&')));
      }
      return;
    }
    if (typeof obj !== 'object') return;
    if (seen.has(obj)) return;
    seen.add(obj);
    if (Array.isArray(obj)) {
      for (const v of obj) extractM3u8Strings(v, out, seen, depth + 1);
      return;
    }
    // Prefer manifest-like properties first
    const preferred = ['hlsMasterManifestUrl', 'masterManifestUrl', 'manifestUrl', 'playbackUrl', 'streamingUrl', 'rootUrl', 'url', 'src'];
    for (const p of preferred) {
      if (typeof obj[p] === 'string') extractM3u8Strings(obj[p], out, seen, depth + 1);
    }
    for (const key of Object.keys(obj)) {
      if (preferred.includes(key)) continue;
      const val = obj[key];
      if (val && typeof val === 'object') extractM3u8Strings(val, out, seen, depth + 1);
      else if (typeof val === 'string' && val.includes('.m3u8')) extractM3u8Strings(val, out, seen, depth + 1);
    }
  }

  function linkedinUrnIds(obj, ctx) {
    const next = { ...ctx };
    const candidates = [
      obj.entityUrn, obj.activityUrn, obj.urn, obj.dashEntityUrn,
      obj.backendUrn, obj.videoUrn, obj.referencedEntityUrn, obj.updateUrn
    ].filter((x) => typeof x === 'string');
    for (const c of candidates) {
      const m = c.match(/urn:li:(?:activity|ugcPost|share|article):(\d+)/i);
      if (m) {
        next.linkedinId = m[1];
        next.linkedinUrn = c;
        break;
      }
      const m2 = c.match(/activity[:-](\d+)/i);
      if (m2) {
        next.linkedinId = m2[1];
        next.linkedinUrn = c;
      }
    }
    if (!next.linkedinId && (typeof obj.id === 'string' || typeof obj.id === 'number')) {
      if (/^\d{6,}$/.test(String(obj.id))) next.linkedinId = String(obj.id);
    }
    return next;
  }

  function linkedinAssetIdFromUrl(url) {
    const m = String(url || '').match(/\/(?:vid|image|document)\/(?:v\d+\/)?([A-Za-z0-9_-]{10,})\//);
    return m ? m[1] : null;
  }

  function linkedinProgressiveVariants(obj) {
    const out = [];
    const seen = new Set();
    const pushVariant = (url, meta) => {
      const clean = String(url || '').replace(/\\u0026/gi, '&').replace(/&amp;/g, '&').replace(/\\\//g, '/');
      if (!/^https?:\/\//i.test(clean)) return;
      if (!/\.mp4(?:[?#]|$)/i.test(clean) && !/dms\.licdn\.com/i.test(clean)) return;
      if (seen.has(clean)) return;
      seen.add(clean);
      const height = Number(meta && meta.height) || Number((clean.match(/mp4-(\d{3,4})p/i) || [])[1]) || 0;
      const width = Number(meta && meta.width) || 0;
      const bitrate = Number(meta && meta.bitrate) || 0;
      out.push({
        url: clean,
        label: height ? `${height}p` : 'MP4',
        width,
        height,
        bitrate,
        streamType: 'progressive',
        isDash: false,
        hasAudio: true,
        audioUrl: null,
        quality: height ? `${height}p` : 'MP4'
      });
    };

    const streams = Array.isArray(obj && obj.progressiveStreams) ? obj.progressiveStreams : [];
    for (const s of streams) {
      if (!s || typeof s !== 'object') continue;
      const mediaType = String(s.mediaType || s.mimeType || s.type || '').toLowerCase();
      if (mediaType && !mediaType.includes('mp4') && !mediaType.includes('video')) continue;
      const locs = Array.isArray(s.streamingLocations) ? s.streamingLocations : [];
      for (const loc of locs) {
        const url = typeof loc === 'string' ? loc : (loc && (loc.url || loc.src));
        if (url) pushVariant(url, s);
      }
      if (typeof s.url === 'string') pushVariant(s.url, s);
    }

    // Some payloads expose a single progressive URL directly.
    for (const key of ['progressiveUrl', 'progressiveDownloadUrl', 'downloadUrl', 'mp4Url']) {
      const v = obj && obj[key];
      if (typeof v === 'string') pushVariant(v, obj);
    }

    // Dedup by URL done; sort highest quality first for deterministic selection.
    out.sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate) || (a.url < b.url ? -1 : 1));
    return out;
  }

  function buildLinkedInRecordFromObject(obj, ctx) {
    const m3u8s = [];
    extractM3u8Strings(obj, m3u8s, new Set(), 0);
    const unique = [...new Set(m3u8s)];
    // Deterministic: prefer URLs that look like master manifests, else first.
    unique.sort((a, b) => {
      const score = (u) => (/master|manifest|playlist/i.test(u) ? 2 : 0) + (u.length < 500 ? 1 : 0);
      return score(b) - score(a) || (a < b ? -1 : 1);
    });

    const progressive = linkedinProgressiveVariants(obj);
    const hasHls = unique.length > 0;
    const variants = hasHls
      ? unique.slice(0, 5).map((url, i) => ({
        url,
        label: i === 0 ? 'HLS' : `HLS ${i + 1}`,
        streamType: 'hls',
        isDash: false,
        hasAudio: true,
        audioUrl: null,
        quality: 'HLS'
      }))
      : progressive.slice(0, 8);

    if (variants.length === 0) return null;

    // Identity: prefer activity/post id from context, then asset id from stream/poster URL.
    const assetId = linkedinAssetIdFromUrl(progressive[0]?.url || unique[0] || '')
      || linkedinAssetIdFromUrl(obj.thumbnailUrl || obj.thumbnail || obj.posterUrl || '')
      || (typeof obj.entityUrn === 'string' ? (obj.entityUrn.match(/digitalmediaAsset[:\-]([A-Za-z0-9_-]+)/i) || [])[1] : null);
    const id = ctx.linkedinId || (ctx.linkedinUrn ? ctx.linkedinUrn.match(/(\d+)/)?.[1] : null) || assetId;
    if (!id) return null;

    const best = variants[0] || {};
    const quality = best.label || (hasHls ? 'HLS' : 'MP4');
    const rec = finalizeRecord({
      platform: 'linkedin',
      assetId: String(id),
      identityId: String(id),
      postId: ctx.linkedinId ? String(ctx.linkedinId) : (id ? String(id) : null),
      mediaId: assetId ? String(assetId) : String(id),
      poster: obj.thumbnailUrl || obj.thumbnail || obj.posterUrl || null,
      duration: normalizeDuration(obj.duration || obj.videoDuration),
      quality,
      source: location.hostname,
      permalink: ctx.linkedinId ? `https://www.linkedin.com/feed/update/urn:li:activity:${ctx.linkedinId}/` : (assetId ? `https://www.linkedin.com/feed/update/urn:li:digitalmediaAsset:${assetId}/` : location.href),
      extractedBy: hasHls ? 'linkedin-data' : 'linkedin-progressive',
      requiresPageContext: true
    }, variants);
    if (rec) putRecord([id, ctx.linkedinUrn, ctx.linkedinId ? `activity:${ctx.linkedinId}` : null, assetId], rec);
    return rec;
  }

  function scanLinkedInDom() {
    if (PLATFORM !== 'linkedin') return;
    const containers = new Set();
    document.querySelectorAll('[data-urn], [data-id]').forEach((el) => containers.add(el));
    document.querySelectorAll('a[href*="activity"], a[href*="ugcPost"], a[href*="/feed/update/"]').forEach((a) => {
      const c = a.closest('li, article, div[data-urn], div[data-id]') || a.parentElement;
      if (c) containers.add(c);
    });
    document.querySelectorAll('video').forEach((v) => {
      let p = v;
      for (let i = 0; i < 8 && p; i++) {
        if (p.getAttribute && (p.getAttribute('data-urn') || p.getAttribute('data-sources') || p.getAttribute('data-video-sources'))) {
          containers.add(p);
        }
        p = p.parentElement;
      }
    });

    const linkFromContainer = (el) => {
      const attrUrn = el.getAttribute?.('data-urn') || el.getAttribute?.('data-id') || '';
      const m = attrUrn.match(/(?:urn:li:(?:activity|ugcPost):)?(\d{6,})/);
      if (m) return { id: m[1], urn: attrUrn };
      const a = el.querySelector?.('a[href*="activity"], a[href*="ugcPost"], a[href*="/feed/update/"]');
      if (a) {
        const href = a.getAttribute('href') || '';
        const hm = href.match(/(?:activity|ugcPost)[:-](\d+)/i) || href.match(/urn:li:(?:activity|ugcPost):(\d+)/i);
        if (hm) return { id: hm[1], urn: href };
      }
      return null;
    };

    const extractUrlsFromAttrs = (el, out) => {
      if (!el || !el.getAttribute) return;
      const attrs = ['data-sources', 'data-src', 'data-video-sources', 'data-adaptive-streams', 'data-video', 'data-playback-url', 'data-hls-url'];
      for (const a of attrs) {
        const raw = el.getAttribute(a);
        if (!raw) continue;
        const val = String(raw).replace(/&amp;/g, '&');

        // 1) HLS URLs (existing behavior).
        if (val.includes('.m3u8')) {
          const matches = val.match(/https?:\/\/[^\s"'<>]+?\.m3u8[^\s"'<>]*/gi);
          if (matches) matches.forEach((u) => out.push({ url: u.replace(/\\u0026/gi, '&'), kind: 'hls' }));
          if (!matches || matches.length === 0) {
            const escaped = val.match(/https?:\\?\/\\?\/[^\s"'<>]+?\.m3u8[^\s"'<>]*/gi);
            if (escaped) escaped.forEach((u) => out.push({ url: u.replace(/\\\//g, '/').replace(/\\u0026/gi, '&'), kind: 'hls' }));
          }
        }

        // 2) Progressive MP4 URLs. LinkedIn data-sources is commonly JSON:
        //    [{"src":"https://dms.licdn.com/.../mp4-720p-...mp4","type":"video/mp4"}]
        const pushMp4 = (url, meta) => {
          const clean = String(url || '').replace(/\\u0026/gi, '&').replace(/&amp;/g, '&').replace(/\\\//g, '/');
          if (!/^https?:\/\//i.test(clean)) return;
          if (!/\.mp4(?:[?#]|$)/i.test(clean) && !/dms\.licdn\.com\/.*\/vid\//i.test(clean)) return;
          out.push({ url: clean, kind: 'mp4', width: meta && meta.width, height: meta && meta.height, bitrate: meta && (meta.bitrate || meta.bitRate) });
        };

        if (val.trim().startsWith('[') || val.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(val);
            const items = Array.isArray(parsed) ? parsed : [parsed];
            for (const item of items) {
              if (!item) continue;
              if (typeof item === 'string') { pushMp4(item, null); continue; }
              const src = item.src || item.url || (item.data && (item.data.src || item.data.url));
              const type = String(item.type || item.mediaType || item.mimeType || '').toLowerCase();
              if (src && (!type || type.includes('mp4') || type.includes('video') || /\.mp4/i.test(String(src)))) {
                pushMp4(src, item);
              }
            }
            continue;
          } catch {
            // Fall through to regex extraction.
          }
        }

        if (/\.mp4(?:[?#"']|$)/i.test(val) || /dms\.licdn\.com\/.*\/vid\//i.test(val)) {
          const mp4s = val.match(/https?:[^"'\s<>]+?\.mp4[^"'\s<>]*/gi) || [];
          mp4s.forEach((u) => pushMp4(u, null));
        }
      }
    };

    for (const container of containers) {
      const ident = linkFromContainer(container);
      if (!ident) continue;
      const found = [];
      if (container.tagName === 'VIDEO') extractUrlsFromAttrs(container, found);
      container.querySelectorAll?.('video').forEach((v) => {
        extractUrlsFromAttrs(v, found);
        let p = v.parentElement;
        for (let i = 0; i < 4 && p; i++) { extractUrlsFromAttrs(p, found); p = p.parentElement; }
      });
      extractUrlsFromAttrs(container, found);
      if (found.length === 0) continue;

      const seenUrls = new Set();
      const deduped = [];
      for (const item of found) {
        const key = String(item.url || '');
        if (!key || seenUrls.has(key)) continue;
        seenUrls.add(key);
        deduped.push(item);
      }

      const hls = deduped.filter((x) => x.kind === 'hls');
      const mp4s = deduped.filter((x) => x.kind === 'mp4');
      const useHls = hls.length > 0;
      const variants = useHls
        ? hls.map((x, i) => ({
          url: x.url,
          label: i === 0 ? 'HLS' : `HLS ${i + 1}`,
          streamType: 'hls',
          isDash: false,
          hasAudio: true,
          audioUrl: null,
          quality: 'HLS'
        }))
        : mp4s.map((x) => {
          const height = Number(x.height) || Number((String(x.url).match(/mp4-(\d{3,4})p/i) || [])[1]) || 0;
          return {
            url: x.url,
            label: height ? `${height}p` : 'MP4',
            width: Number(x.width) || 0,
            height,
            bitrate: Number(x.bitrate) || 0,
            streamType: 'progressive',
            isDash: false,
            hasAudio: true,
            audioUrl: null,
            quality: height ? `${height}p` : 'MP4'
          };
        }).sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate));

      if (variants.length === 0) continue;
      const assetId = linkedinAssetIdFromUrl(variants[0].url);
      const rec = finalizeRecord({
        platform: 'linkedin',
        assetId: String(ident.id),
        identityId: String(ident.id),
        postId: String(ident.id),
        mediaId: assetId ? String(assetId) : String(ident.id),
        source: location.hostname,
        permalink: `https://www.linkedin.com/feed/update/urn:li:activity:${ident.id}/`,
        extractedBy: useHls ? 'linkedin-dom-sources' : 'linkedin-dom-progressive',
        requiresPageContext: true
      }, variants);
      if (rec) putRecord([ident.id, ident.urn, `activity:${ident.id}`, assetId], rec);
    }
  }

  // ---------- Generic recursive extraction ----------

  function extractFromObject(obj, depth = 0, ctx = {}) {
    if (!obj || typeof obj !== 'object' || depth > 18) return ctx;
    if (Array.isArray(obj)) {
      const baseCtx = { ...ctx };
      for (let i = 0; i < obj.length; i++) {
        // Isolate sibling contexts so one item's id never leaks onto the next item.
        extractFromObject(obj[i], depth + 1, { ...baseCtx });
      }
      return baseCtx;
    }

    let nextCtx = ctx;

    try {
      if (PLATFORM === 'instagram' || PLATFORM === 'threads') {
        nextCtx = extractMetaObject(obj, nextCtx);
      } else if (PLATFORM === 'facebook') {
        nextCtx = extractFacebookObject(obj, nextCtx);
      } else if (PLATFORM === 'tiktok') {
        const rec = buildTikTokRecord(obj, nextCtx);
        if (rec) nextCtx = { ...nextCtx, id: rec.identityId };
        // TikTok objects may have video nested under itemStruct; recursion handles it.
        if (obj.id && (obj.video || obj.itemStruct)) nextCtx = { ...nextCtx, id: String(obj.id) };
      } else if (PLATFORM === 'x') {
        nextCtx = extractXObject(obj, nextCtx);
      } else if (PLATFORM === 'reddit') {
        nextCtx = extractRedditObject(obj, nextCtx);
      } else if (PLATFORM === 'pinterest') {
        buildPinterestRecord(obj, nextCtx);
        if (obj.id && obj.videos) nextCtx = { ...nextCtx, pinId: String(obj.id) };
      } else if (PLATFORM === 'linkedin') {
        nextCtx = linkedinUrnIds(obj, nextCtx);
        const hasVideoKeys = obj.adaptiveStreams || obj.progressiveStreams || obj.videoPlayMetadata ||
          obj.playbackVideo || obj.hlsMasterManifestUrl || obj.masterManifestUrl ||
          (typeof obj.manifestUrl === 'string' && obj.manifestUrl.includes('.m3u8'));
        if (hasVideoKeys) {
          buildLinkedInRecordFromObject(obj, nextCtx);
        } else if (nextCtx.linkedinId) {
          // Only do the bounded deep scan when this object directly holds an m3u8 string value.
          let hasDirectM3u8 = false;
          for (const k of Object.keys(obj)) {
            const v = obj[k];
            if (typeof v === 'string' && v.includes('.m3u8')) { hasDirectM3u8 = true; break; }
          }
          if (hasDirectM3u8) buildLinkedInRecordFromObject(obj, nextCtx);
        }
      }
    } catch {
      // Never break the host page
    }

    const childCtx = { ...nextCtx };
    for (const key in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
      // Carousel children were already extracted with unique assetIds above.
      if ((PLATFORM === 'instagram' || PLATFORM === 'threads') && key === 'carousel_media') continue;
      const val = obj[key];
      if (val && typeof val === 'object') {
        // Isolate sibling contexts so ids from one child never leak to another.
        extractFromObject(val, depth + 1, { ...childCtx });
      }
    }
    return nextCtx;
  }

  function platformKeywords() {
    switch (PLATFORM) {
      case 'instagram':
      case 'threads': return ['video_versions', 'video_dash_manifest', 'carousel_media', 'dash_manifest'];
      case 'facebook': return ['playable_url', 'videoDeliveryResponse', 'progressive_urls', 'browser_native_hd_url', 'dash_manifest'];
      case 'tiktok': return ['__UNIVERSAL_DATA_FOR_REHYDRATION__', 'SIGI_STATE', 'playAddr', 'bitrateInfo', 'downloadAddr'];
      case 'x': return ['video_info', 'extended_entities', 'variants'];
      case 'reddit': return ['reddit_video', 'fallback_url', 'crosspost_parent_list', 'secure_media'];
      case 'pinterest': return ['video_list', 'V_HLSV4', 'V_720P', '__PWS_DATA__', 'V_480P'];
      case 'linkedin': return ['adaptiveStreams', 'progressiveStreams', '.m3u8', 'videoPlayMetadata', 'masterManifestUrl'];
      default: return [];
    }
  }

  function hasRelevantKeywords(text) {
    const kws = platformKeywords();
    if (kws.length === 0) return false;
    return kws.some((k) => text.includes(k));
  }

  function extractBalancedJson(text, startIdx) {
    const open = text[startIdx];
    if (open !== '{' && open !== '[') return null;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inStr = false;
    let escape = false;
    for (let i = startIdx; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) return text.slice(startIdx, i + 1);
      }
    }
    return null;
  }

  const SCRIPT_MARKERS = [
    '__UNIVERSAL_DATA_FOR_REHYDRATION__',
    'SIGI_STATE',
    '__PWS_DATA__',
    '__PWS_INITIAL_PROPS__',
    '__INITIAL_STATE__',
    '__APOLLO_STATE__',
    '__NEXT_DATA__',
    'window.__',
    ' = '
  ];

  function parseScriptText(text) {
    if (!text || typeof text !== 'string') return;
    const trimmed = text.trim();
    if (trimmed.length < 20 || trimmed.length > 8000000) return;
    if (!hasRelevantKeywords(trimmed)) return;

    const cleaned = trimmed.replace(/^for\s*\(\s*;\s*;\s*\)\s*;/, '').trim();
    if ((cleaned.startsWith('{') || cleaned.startsWith('['))) {
      try {
        extractFromObject(JSON.parse(cleaned), 0, {});
        return;
      } catch {}
    }

    for (const marker of SCRIPT_MARKERS) {
      let idx = trimmed.indexOf(marker);
      let tries = 0;
      while (idx >= 0 && tries < 3) {
        const braceIdx = trimmed.indexOf('{', idx + marker.length);
        const bracketIdx = trimmed.indexOf('[', idx + marker.length);
        let start = -1;
        if (braceIdx >= 0 && bracketIdx >= 0) start = Math.min(braceIdx, bracketIdx);
        else start = braceIdx >= 0 ? braceIdx : bracketIdx;
        if (start < 0) break;
        const jsonText = extractBalancedJson(trimmed, start);
        if (jsonText) {
          try {
            extractFromObject(JSON.parse(jsonText), 0, {});
            return;
          } catch {}
        }
        idx = trimmed.indexOf(marker, idx + marker.length);
        tries++;
      }
    }

    // Meta sometimes sends newline-delimited JSON chunks
    if (trimmed.includes('\n')) {
      const lines = trimmed.split('\n');
      if (lines.length < 200) {
        for (const line of lines) {
          const t = line.trim();
          if (t.length > 20 && ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']')))) {
            try { extractFromObject(JSON.parse(t), 0, {}); } catch {}
          }
        }
      }
    }
  }

  function ingestText(text) {
    if (!text || typeof text !== 'string') return;
    if (!hasRelevantKeywords(text)) return;
    parseScriptText(text);
  }

  function scanEmbeddedScripts() {
    if (!PLATFORM) return;
    try {
      document.querySelectorAll('script').forEach((s) => {
        const txt = s.textContent || '';
        if (txt.length > 20 && txt.length < 8000000) parseScriptText(txt);
      });
    } catch {}
  }

  function ingestHtml(html) {
    if (!html || typeof html !== 'string') return;
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      doc.querySelectorAll('script').forEach((s) => {
        const txt = s.textContent || '';
        if (txt.length > 20 && txt.length < 8000000) parseScriptText(txt);
      });
    } catch {}
  }

  // ---------- Network interception ----------

  const origFetch = window.fetch;
  if (typeof origFetch === 'function' && PLATFORM) {
    window.fetch = function (...args) {
      const p = origFetch.apply(this, args);
      try {
        const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
        if (shouldInspectUrl(url)) {
          p.then((response) => {
            try {
              const ct = (response.headers.get('content-type') || '').toLowerCase();
              if (ct.startsWith('video/') || ct.startsWith('image/') || ct.startsWith('audio/')) return;
              if (typeof response.clone !== 'function') return;
              response.clone().text().then((txt) => {
                if (txt && txt.length < 6000000) ingestText(txt);
              }).catch(() => {});
            } catch {}
          }).catch(() => {});
        }
      } catch {}
      return p;
    };
  }

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__mcUrl = String(url || '');
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    if (PLATFORM) {
      this.addEventListener('load', () => {
        try {
          if (this.__mcUrl && shouldInspectUrl(this.__mcUrl)) {
            if (this.responseType === '' || this.responseType === 'text') {
              const txt = this.responseText;
              if (txt && txt.length < 6000000) ingestText(txt);
            }
          }
        } catch {}
      });
    }
    return origSend.apply(this, args);
  };

  function shouldInspectUrl(url) {
    const u = String(url || '');
    if (!u || u.startsWith('data:') || u.startsWith('blob:')) return false;
    switch (PLATFORM) {
      case 'instagram':
      case 'facebook':
        return /graphql|\/api\/|\.json/i.test(u);
      case 'threads':
        // Threads delivers post media JSON via /ajax/... fetches as well.
        return /graphql|\/api\/|\.json|\/ajax\//i.test(u);
      case 'x':
        return /graphql|\/i\/api\/|\/1\.1\//i.test(u);
      case 'tiktok':
        return /\/api\/|item\/detail|aweme/i.test(u);
      case 'reddit':
        return /\.json(\?|$)|api\/|comments\//i.test(u);
      case 'pinterest':
        return /resource\/|\/api\/|\.json/i.test(u);
      case 'linkedin':
        return /voyager\/api|graphql|\/feed\/updates|\/api\//i.test(u);
      default:
        return /graphql|\/api\//i.test(u);
    }
  }

  // ---------- Refresh / re-resolution ----------

  async function pageFetchRaw(url, opts = {}) {
    try {
      const res = await origFetch.call(window, url, {
        credentials: opts.credentials || 'include',
        headers: opts.headers || {},
        cache: 'no-store',
        redirect: 'follow'
      });
      if (!res) return null;
      const text = await res.text();
      return { ok: res.ok, status: res.status, text, url: res.url || url };
    } catch {
      return null;
    }
  }

  async function refreshForPlatform(platform, id, record) {
    if (!id && !record) return { ok: false };
    const sid = id != null ? String(id) : (record?.identityId != null ? String(record.identityId) : '');
    let fresh = false;
    let identitySource = null;

    try {
      if (platform === 'instagram') {
        const numericId = /^\d+$/.test(sid) ? sid : shortcodeToMediaId(sid);
        if (numericId) {
          const r = await pageFetchRaw(`/api/v1/media/${numericId}/info/`, {
            headers: { 'x-ig-app-id': '936619743392459', Accept: 'application/json' }
          });
          if (r && r.ok && r.text) {
            ingestText(r.text);
            fresh = true;
            identitySource = 'ig-api';
          }
        }
        // Also try permalink HTML if API missed
        if (!fresh && record?.permalink) {
          const r = await pageFetchRaw(record.permalink);
          if (r && r.ok) { ingestHtml(r.text); fresh = true; }
        }
      } else if (platform === 'threads') {
        const urls = [];
        if (record?.permalink) urls.push(record.permalink);
        if (sid && String(location.href || '').includes(sid)) urls.push(location.href);
        if (sid) {
          // Prefer the real Threads permalink shape: /@<user>/post/<code>.
          // The old /post/<code> shape is not a stable permalink.
          try {
            const anchors = Array.from(document.querySelectorAll(`a[href*="/post/${sid}"]`));
            for (const a of anchors) {
              const href = a.getAttribute('href') || a.href || '';
              const m = href.match(/\/@[^/?#]+\/post\/([A-Za-z0-9_-]+)/);
              if (m && m[1] === sid) {
                const abs = new URL(href, location.origin).toString();
                urls.push(abs);
              }
            }
          } catch {}
          // Last-resort fallback (legacy shape) only if nothing else works.
          urls.push(`https://www.threads.net/post/${sid}`);
        }
        for (const u of [...new Set(urls.filter(Boolean))]) {
          const r = await pageFetchRaw(u);
          if (r && r.ok && r.text && hasRelevantKeywords(r.text)) {
            ingestHtml(r.text);
            fresh = true;
            break;
          }
        }
        scanEmbeddedScripts();
      } else if (platform === 'facebook') {
        scanEmbeddedScripts();
        const urls = [];
        if (record?.permalink) urls.push(record.permalink);
        if (sid) {
          urls.push(`https://www.facebook.com/reel/${sid}/`);
          urls.push(`https://www.facebook.com/watch/?v=${sid}`);
        }
        for (const u of [...new Set(urls)]) {
          const r = await pageFetchRaw(u);
          if (r && r.ok && r.text && hasRelevantKeywords(r.text)) {
            ingestHtml(r.text);
            fresh = true;
            break;
          }
        }
      } else if (platform === 'tiktok') {
        const apiUrls = [
          `/api/item/detail/?itemId=${encodeURIComponent(sid)}&aid=1988`,
          `/api/item/detail/?itemId=${encodeURIComponent(sid)}`
        ];
        for (const apiUrl of apiUrls) {
          const r = await pageFetchRaw(apiUrl, { headers: { Accept: 'application/json' } });
          if (r && r.ok && r.text && hasRelevantKeywords(r.text)) {
            ingestText(r.text);
            fresh = true;
            if (findCandidates(platform, sid).length > 0) break;
          }
        }
        if (!fresh) {
          scanEmbeddedScripts();
          const permalink = record?.permalink || (location.href.includes(sid) ? location.href : null);
          if (permalink) {
            const r = await pageFetchRaw(permalink);
            if (r && r.ok && r.text && hasRelevantKeywords(r.text)) {
              ingestHtml(r.text);
              fresh = true;
            }
          }
        }
      } else if (platform === 'x') {
        const syn = await pageFetchRaw(`https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(sid)}&lang=en`, { credentials: 'omit' });
        if (syn && syn.ok && syn.text && hasRelevantKeywords(syn.text)) {
          ingestText(syn.text);
          fresh = true;
          identitySource = 'graphql-index';
        }
        scanEmbeddedScripts();
      } else if (platform === 'reddit') {
        const permalink = record?.permalink || (location.href.includes(sid) ? location.href : null);
        const urls = [];
        if (permalink) {
          try {
            const u = new URL(permalink);
            const basePath = u.pathname.replace(/\/+$/, '');
            const jsonPath = /\.json$/i.test(basePath) ? basePath : `${basePath}.json`;
            urls.push(`${u.origin}${jsonPath}?raw_json=1`);
            urls.push(`https://www.reddit.com${jsonPath}?raw_json=1`);
          } catch {}
        }
        if (urls.length === 0 && sid) {
          const jsonPath = `/comments/${encodeURIComponent(sid)}.json?raw_json=1`;
          try { urls.push(`${location.origin}${jsonPath}`); } catch {}
          urls.push(`https://www.reddit.com${jsonPath}`);
        }
        for (const u of [...new Set(urls)]) {
          const r = await pageFetchRaw(u, { headers: { Accept: 'application/json' } });
          if (r && r.ok && r.text && r.text.trim().startsWith('[') && hasRelevantKeywords(r.text)) {
            ingestText(r.text);
            fresh = true;
            if (findCandidates(platform, sid).length > 0) break;
          }
        }
      } else if (platform === 'pinterest') {
        scanEmbeddedScripts();
        const urls = [];
        if (record?.permalink) urls.push(record.permalink);
        if (sid) urls.push(`https://www.pinterest.com/pin/${encodeURIComponent(sid)}/`);
        for (const u of [...new Set(urls)]) {
          const r = await pageFetchRaw(u);
          if (r && r.ok && r.text && hasRelevantKeywords(r.text)) {
            ingestHtml(r.text);
            fresh = true;
            if (findCandidates(platform, sid).length > 0) break;
          }
        }
      } else if (platform === 'linkedin') {
        scanEmbeddedScripts();
        scanLinkedInDom();
        fresh = findCandidates(platform, sid).length > 0;
      }
    } catch {}

    return { ok: fresh, identitySource };
  }

  // ---------- Identity / lookup ----------

  const IG_RESERVED_PATH_IDS = new Set([
    'audio', 'original_audio', 'music', 'explore', 'search', 'tags', 'direct', 'stories',
    'accounts', 'emails', 'challenge', 'developer', 'legal', 'about', 'privacy', 'terms',
    'reels', 'reel', 'p', 'tv', 'live', 'nametag', 'web', 'directory', 'locations'
  ]);

  function extractInstagramPostIdFromUrl(urlStr) {
    let pathname = '';
    try {
      pathname = new URL(urlStr || location.href).pathname;
    } catch {
      pathname = String(urlStr || '').split(/[?#]/)[0];
    }
    const m = pathname.match(/^\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)(?:\/|$)/);
    if (!m) return null;
    const id = m[1];
    if (!/^[A-Za-z0-9_-]{4,}$/.test(id)) return null;
    if (IG_RESERVED_PATH_IDS.has(id.toLowerCase())) return null;
    return id;
  }

  function extractIdFromUrl(urlStr, platform) {
    try {
      const u = new URL(urlStr || location.href);
      const path = u.pathname;
      switch (platform) {
        case 'instagram': {
          return extractInstagramPostIdFromUrl(urlStr || location.href);
        }
        case 'facebook': {
          const m = path.match(/\/(?:reel|videos|posts|permalink)\/(\d+)/) || path.match(/\/groups\/[^/]+\/(?:posts|permalink)\/(\d+)/);
          if (m) return m[1];
          return u.searchParams.get('v') || u.searchParams.get('story_fbid') || null;
        }
        case 'threads': {
          const m = path.match(/\/(?:post|t)\/([A-Za-z0-9_-]+)/);
          return m ? m[1] : null;
        }
        case 'tiktok': {
          const m = path.match(/\/video\/(\d+)/);
          if (m) return m[1];
          const q = u.searchParams.get('item_id') || u.searchParams.get('video_id');
          return q || null;
        }
        case 'x': {
          const m = path.match(/\/status\/(\d+)/);
          return m ? m[1] : null;
        }
        case 'reddit': {
          const m = path.match(/\/comments\/([a-z0-9]+)/i);
          return m ? m[1] : null;
        }
        case 'pinterest': {
          const m = path.match(/\/pin\/(\d+)/);
          return m ? m[1] : null;
        }
        case 'linkedin': {
          const m = path.match(/(?:activity|ugcPost)[:-](\d+)/i) || path.match(/-(\d{8,})(?:-|$)/);
          return m ? m[1] : null;
        }
        default:
          return null;
      }
    } catch {
      return null;
    }
  }

  function candidateKeyVariants(platform, id) {
    const out = [];
    if (id == null) return out;
    const raw = String(id).trim();
    if (!raw) return out;
    out.push(raw);
    if (platform === 'instagram' || platform === 'threads') {
      if (/^[A-Za-z0-9_-]+$/.test(raw) && !/^\d+$/.test(raw)) {
        const num = shortcodeToMediaId(raw);
        if (num) out.push(num);
      }
    }
    if (platform === 'reddit') {
      const clean = cleanRedditId(raw);
      if (clean) { out.push(clean); out.push(`t3_${clean}`); }
    }
    if (platform === 'linkedin') {
      const digits = raw.match(/(\d{6,})/);
      if (digits) out.push(digits[1]);
    }
    return [...new Set(out)];
  }

  function findCandidates(platform, id) {
    const keys = candidateKeyVariants(platform, id);
    const byUid = new Map();
    for (const k of keys) {
      const arr = mediaIndex.get(`${platform}:${k}`) || [];
      for (const rec of arr) {
        const prev = byUid.get(rec.uid);
        if (!prev || (rec.indexedAt || 0) >= (prev.indexedAt || 0)) byUid.set(rec.uid, rec);
      }
    }
    return [...byUid.values()].sort((a, b) => (b.indexedAt || 0) - (a.indexedAt || 0));
  }

  function canonicalUrlForMatch(rawUrl) {
    if (!rawUrl) return '';
    if (R && typeof R.normalizeUrl === 'function') {
      try { return R.normalizeUrl(rawUrl).canonical; } catch {}
    }
    try {
      const u = new URL(rawUrl);
      return u.hostname.toLowerCase() + (u.pathname.replace(/\/+$/, '') || '/');
    } catch {
      return String(rawUrl).split('#')[0].split('?')[0];
    }
  }

  function scoreCandidate(rec, fp, domContext) {
    let score = 0;
    if (fp) {
      if (Number.isFinite(fp.duration) && fp.duration > 0 && Number.isFinite(rec.duration) && rec.duration > 0) {
        const tol = Math.max(0.75, fp.duration * 0.1);
        const diff = Math.abs(rec.duration - fp.duration);
        if (diff <= tol) score += 100;
        else if (diff <= tol * 2.5) score += 40;
        else if (diff > Math.max(3, tol * 4)) score -= 80;
      }
      if (Number.isFinite(fp.videoHeight) && fp.videoHeight > 0 && Number.isFinite(rec.height) && rec.height > 0) {
        if (rec.height === fp.videoHeight) score += 40;
        else if (Math.abs(rec.height - fp.videoHeight) <= 120) score += 15;
      }
      if (Number.isFinite(fp.videoWidth) && fp.videoWidth > 0 && Number.isFinite(rec.width) && rec.width > 0) {
        if (rec.width === fp.videoWidth) score += 20;
      }
    }
    if (domContext && typeof domContext === 'object') {
      const dc = domContext;
      const dur = Number.isFinite(dc.duration) && dc.duration > 0 ? dc.duration : null;
      if (dur && Number.isFinite(rec.duration) && rec.duration > 0) {
        const diff = Math.abs(rec.duration - dur);
        const tol = Math.max(0.75, dur * 0.1);
        if (diff <= tol) score += 100;
        else if (diff <= tol * 2.5) score += 40;
        else if (diff > Math.max(3, tol * 4)) score -= 90;
      }
      const elemW = Number.isFinite(dc.width) ? dc.width : 0;
      const elemH = Number.isFinite(dc.height) ? dc.height : 0;
      if (elemW > 0 && elemH > 0) {
        if (rec.width === elemW && rec.height === elemH) score += 35;
        else if (Number.isFinite(rec.height) && Math.abs(rec.height - elemH) <= 120) score += 10;
      }
      const elemUrls = new Set();
      for (const u of [dc.currentSrc, ...(Array.isArray(dc.sources) ? dc.sources : [])]) {
        if (!u || /^blob:/i.test(u)) continue;
        const c = canonicalUrlForMatch(u);
        if (c) elemUrls.add(c);
      }
      if (elemUrls.size > 0) {
        const recUrls = [rec.url, ...(Array.isArray(rec.variants) ? rec.variants.map((v) => v && v.url) : []), rec.audioUrl, rec.dashUrl]
          .filter(Boolean).map(canonicalUrlForMatch);
        if (recUrls.some((u) => elemUrls.has(u))) score += 160;
      }
      const elemPosters = new Set();
      for (const p of [dc.poster, ...((dc.container && dc.container.posterUrls) || [])]) {
        if (!p) continue;
        const c = canonicalUrlForMatch(p);
        if (c) elemPosters.add(c);
      }
      if (rec.poster) {
        const rp = canonicalUrlForMatch(rec.poster);
        if (rp && elemPosters.has(rp)) score += 70;
      }
      const dcIdx = dc.container && dc.container.mediaIndex != null ? Number(dc.container.mediaIndex) : null;
      const dcCount = dc.container && dc.container.mediaCount != null ? Number(dc.container.mediaCount) : null;
      const recIdx = rec.carouselIndex != null ? Number(rec.carouselIndex) :
        (rec.mediaIndex != null ? Number(rec.mediaIndex) : null);
      if (dcCount > 1 && dcIdx != null && recIdx != null) {
        if (recIdx === dcIdx) score += 120;
        else score -= 300;
      }
    }
    return score;
  }

  function selectCandidate(list, fp, domContext) {
    if (!list || list.length === 0) return null;
    if (list.length === 1) return list[0];
    const scored = list.map((rec, idx) => ({ rec, idx, score: scoreCandidate(rec, fp, domContext) }));
    scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
    return scored[0].rec;
  }

  function matchesPinnedIdentity(pinned, rec) {
    if (!pinned || !rec) return false;
    if (R && typeof R.isSameMediaIdentity === 'function') {
      try { return R.isSameMediaIdentity(pinned, rec); } catch {}
    }
    const pMedia = pinned.mediaId != null ? String(pinned.mediaId) : '';
    const rMedia = rec.mediaId != null ? String(rec.mediaId) : '';
    if (pMedia && rMedia) return pMedia === rMedia;
    const pAsset = pinned.assetId != null ? String(pinned.assetId) : '';
    const rAsset = rec.assetId != null ? String(rec.assetId) : '';
    if (pAsset && rAsset) return pAsset === rAsset;
    const pKey = pinned.canonicalMediaKey || pinned.identityKey || '';
    const rKey = rec.canonicalMediaKey || '';
    if (pKey && rKey) return pKey === rKey;
    if (pinned.url && rec.url) return canonicalUrlForMatch(pinned.url) === canonicalUrlForMatch(rec.url);
    return false;
  }

  async function handleLookup(req) {
    const platform = req.platform || PLATFORM;
    if (!platform) {
      return { item: null, matchedId: null, identitySource: req.identitySource || 'url', candidates: [] };
    }
    scanEmbeddedScripts();
    if (platform === 'linkedin') scanLinkedInDom();

    let id = req.id != null ? req.id : extractIdFromUrl(req.url || location.href, platform);
    let idSource = req.identitySource || (req.id != null ? 'dom-permalink' : 'url');
    if (id == null) id = extractIdFromUrl(req.url || location.href, platform);

    const record = req.record || null;
    const domContext = req.domContext || null;
    const pinnedIdentity = req.pinnedIdentity || null;
    let candidates = findCandidates(platform, id);
    let refreshInfo = null;

    if (req.refresh || candidates.length === 0) {
      refreshInfo = await refreshForPlatform(platform, id, candidates[0] || record);
      if (platform === 'linkedin') scanLinkedInDom();
      candidates = findCandidates(platform, id);
      if (refreshInfo && refreshInfo.identitySource) idSource = refreshInfo.identitySource;
    }

    if (candidates.length === 0 && !id) {
      // Try extracting an id from the parsed page URL once more
      id = extractIdFromUrl(location.href, platform);
      if (id) {
        if (req.refresh || candidates.length === 0) {
          refreshInfo = await refreshForPlatform(platform, id, null);
          candidates = findCandidates(platform, id);
        }
      }
    }

    let matching = candidates;
    let pinnedConflict = false;
    let pinnedReason = null;
    if (pinnedIdentity) {
      matching = candidates.filter((rec) => matchesPinnedIdentity(pinnedIdentity, rec));
      if (matching.length === 0) {
        pinnedConflict = true;
        pinnedReason = 'refreshed media does not match the pinned collected identity';
      }
    }

    const selected = selectCandidate(matching, req.fingerprint || null, domContext);
    const clientCandidates = (matching.length ? matching : candidates).map((rec) => ({
      ...rec,
      platform,
      candidateSource: 'extractor',
      identitySource: idSource,
      matchedId: id != null ? String(id) : rec.identityId
    }));

    if (!selected) {
      return {
        item: null,
        matchedId: id || null,
        identitySource: idSource,
        candidates: clientCandidates,
        conflict: pinnedConflict,
        reason: pinnedConflict ? pinnedReason : null
      };
    }

    const item = {
      ...selected,
      platform,
      identityId: id != null ? String(id) : selected.identityId,
      identitySource: idSource,
      matchedId: id != null ? String(id) : selected.identityId
    };
    return {
      item,
      matchedId: id != null ? String(id) : selected.identityId,
      identitySource: idSource,
      ambiguous: matching.length > 1,
      candidates: clientCandidates,
      conflict: false
    };
  }

  function base64FromBytes(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  async function handlePageFetch(req) {
    try {
      const headers = {};
      if (req.headers && typeof req.headers === 'object') {
        for (const [k, v] of Object.entries(req.headers)) {
          if (v != null) headers[k] = String(v);
        }
      }
      const res = await origFetch.call(window, req.url, {
        method: req.method || 'GET',
        credentials: 'include',
        headers,
        cache: 'no-store',
        redirect: 'follow',
        referrerPolicy: 'strict-origin-when-cross-origin'
      });
      const buf = await res.arrayBuffer();
      const bytes = new Uint8Array(buf);
      window.postMessage({
        type: 'MC_FETCH_RESOURCE_RESULT',
        requestId: req.requestId,
        ok: res.ok,
        status: res.status,
        contentType: res.headers.get('content-type') || '',
        contentLength: parseInt(res.headers.get('content-length') || '0', 10) || null,
        contentEncoding: res.headers.get('content-encoding') || '',
        finalUrl: res.url || req.url,
        dataBase64: base64FromBytes(bytes),
        via: 'page'
      }, '*');
    } catch (err) {
      window.postMessage({
        type: 'MC_FETCH_RESOURCE_RESULT',
        requestId: req.requestId,
        ok: false,
        error: String(err && err.message ? err.message : err),
        via: 'page'
      }, '*');
    }
  }

  window.addEventListener('message', async (e) => {
    if (e.source !== window || !e.data || typeof e.data !== 'object') return;
    const data = e.data;
    if (data.type === 'MC_LOOKUP_MEDIA') {
      try {
        const result = await handleLookup(data);
        window.postMessage({
          type: 'MC_LOOKUP_MEDIA_RESULT',
          requestId: data.requestId,
          matchedId: result.matchedId,
          identitySource: result.identitySource,
          item: result.item,
          candidates: Array.isArray(result.candidates) ? result.candidates : [],
          conflict: Boolean(result.conflict),
          reason: result.reason || null,
          ambiguous: Boolean(result.ambiguous)
        }, '*');
      } catch (err) {
        window.postMessage({
          type: 'MC_LOOKUP_MEDIA_RESULT',
          requestId: data.requestId,
          matchedId: data.id || null,
          identitySource: data.identitySource || 'url',
          item: null,
          candidates: [],
          conflict: false,
          reason: null,
          error: String(err && err.message ? err.message : err)
        }, '*');
      }
      return;
    }
    if (data.type === 'MC_FETCH_RESOURCE') {
      await handlePageFetch(data);
    }
  });

  // Initial scans
  function initialScan() {
    if (!PLATFORM) return;
    scanEmbeddedScripts();
    if (PLATFORM === 'linkedin') scanLinkedInDom();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initialScan, { once: true });
  } else {
    initialScan();
  }
})();
