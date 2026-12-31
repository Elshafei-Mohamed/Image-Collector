// ============================================
// Media Collector — universal HLS/DASH/direct download pipeline
// Resolves manifests, validates every response, downloads all segments, muxes with Mediabunny.
// ============================================
(function (root) {
  'use strict';

  const U = root.MediaCollectorUtils;

  function makeError(message, code, extra) {
    const err = new Error(message);
    err.code = code || 'MEDIA_ERROR';
    if (extra) Object.assign(err, extra);
    return err;
  }

  function isM3u8Url(url) {
    try {
      const u = new URL(url);
      return u.pathname.toLowerCase().endsWith('.m3u8') || /mpegurl/i.test(u.pathname);
    } catch {
      return /\.m3u8(\?|#|$)/i.test(String(url || ''));
    }
  }

  function isMpdUrl(url) {
    try {
      const u = new URL(url);
      return u.pathname.toLowerCase().endsWith('.mpd');
    } catch {
      return /\.mpd(\?|#|$)/i.test(String(url || ''));
    }
  }

  function mimeFromContainer(container) {
    if (container === 'mp4') return 'video/mp4';
    if (container === 'webm') return 'video/webm';
    if (container === 'ts') return 'video/mp2t';
    if (container === 'aac') return 'audio/aac';
    return 'application/octet-stream';
  }

  function normalizeFetchResult(res) {
    if (!res) return null;
    if (res.bytes instanceof Uint8Array) return res;
    if (res.bytes instanceof ArrayBuffer) return { ...res, bytes: new Uint8Array(res.bytes) };
    if (res.bytes && res.bytes.buffer instanceof ArrayBuffer) {
      return { ...res, bytes: new Uint8Array(res.bytes.buffer, res.bytes.byteOffset || 0, res.bytes.byteLength) };
    }
    return res;
  }

  async function fetchValidated(url, item, deps, kind, opts = {}) {
    let res;
    try {
      res = normalizeFetchResult(await deps.fetchResource(url, item, opts));
    } catch (err) {
      throw makeError(`Network error fetching ${kind} resource: ${err.message || err}`, 'NETWORK_ERROR', { url });
    }
    if (!res) throw makeError(`No response for ${kind} resource`, 'NETWORK_ERROR', { url });
    const validation = U.validateMediaResponse({
      bytes: res.bytes,
      contentType: res.contentType,
      contentLength: res.contentLength,
      contentEncoding: res.contentEncoding,
      status: res.status,
      kind
    });
    if (!validation.ok) {
      throw makeError(validation.reason, validation.code || 'INVALID_RESPONSE', {
        url,
        status: res.status,
        contentType: res.contentType,
        via: res.via
      });
    }
    return { ...res, validation };
  }

  async function fetchValidatedText(url, item, deps, opts = {}) {
    let res;
    try {
      res = normalizeFetchResult(await deps.fetchResource(url, item, opts));
    } catch (err) {
      throw makeError(`Network error fetching manifest: ${err.message || err}`, 'NETWORK_ERROR', { url });
    }
    if (!res) throw makeError('No response for manifest', 'NETWORK_ERROR', { url });
    if (res.status < 200 || res.status >= 300) {
      throw makeError(`Manifest request failed with HTTP ${res.status}`, 'HTTP_STATUS', { url, status: res.status });
    }
    const text = new TextDecoder('utf-8').decode(res.bytes || new Uint8Array());
    const checked = U.validateManifestText(text, res.contentType);
    if (!checked.ok) {
      throw makeError(checked.reason, 'INVALID_MANIFEST_RESPONSE', { url, status: res.status, contentType: res.contentType, via: res.via });
    }
    return { ...res, text };
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function fetchBytesWithRetry(url, item, deps, opts, attempts = 3) {
    let lastErr = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const res = await fetchValidated(url, item, deps, opts.kind || 'segment', opts);
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt < attempts) {
          deps.onProgress && deps.onProgress(`Retry ${attempt}/${attempts - 1}: ${new URL(url).pathname.split('/').pop() || 'segment'}`);
          await sleep(200 * attempt);
        }
      }
    }
    throw lastErr || makeError('Segment fetch failed', 'SEGMENT_FETCH_FAILED');
  }

  async function fetchRangeWithRetry(url, range, item, deps, kind, attempts = 2) {
    const offset = range.offset || 0;
    const length = range.length;
    const end = offset + length - 1;
    let lastErr = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const res = normalizeFetchResult(await deps.fetchResource(url, item, {
          headers: { Range: `bytes=${offset}-${end}` }
        }));
        if (res && res.status >= 200 && res.status < 300 && res.bytes && res.bytes.length > 0) {
          const validation = U.validateMediaResponse({
            bytes: res.bytes,
            contentType: res.contentType,
            status: res.status,
            kind: kind || 'segment'
          });
          if (validation.ok) {
            if (res.status === 206) {
              if (res.bytes.length < length) throw makeError('Range response shorter than requested', 'RANGE_SHORT');
              return res.bytes.subarray(0, length);
            }
            // Server ignored Range and returned full body
            if (res.bytes.length >= offset + length) {
              return res.bytes.subarray(offset, offset + length);
            }
            if (offset === 0 && res.bytes.length >= length) {
              return res.bytes.subarray(0, length);
            }
            throw makeError('Full response shorter than byte range', 'RANGE_SHORT');
          }
          lastErr = makeError(validation.reason, validation.code || 'INVALID_RESPONSE');
        } else {
          lastErr = makeError(`Range fetch HTTP ${res ? res.status : 'no response'}`, 'HTTP_STATUS');
        }
      } catch (err) {
        lastErr = err;
      }
      if (attempt < attempts) await sleep(150 * attempt);
    }
    throw lastErr || makeError('Range fetch failed', 'RANGE_FAILED');
  }

  // ---------- HLS ----------

  function parseHexIv(hex) {
    let clean = String(hex || '').replace(/^0x/i, '').trim();
    if (clean.length % 2) clean = '0' + clean;
    const bytes = new Uint8Array(16);
    const raw = new Uint8Array(clean.length / 2);
    for (let i = 0; i < raw.length; i++) raw[i] = parseInt(clean.substr(i * 2, 2), 16);
    const start = Math.max(0, 16 - raw.length);
    for (let i = 0; i < raw.length && start + i < 16; i++) bytes[start + i] = raw[i];
    return bytes;
  }

  function sequenceIv(sequence) {
    const iv = new Uint8Array(16);
    const view = new DataView(iv.buffer);
    const hi = Math.floor(sequence / 0x100000000);
    const lo = sequence >>> 0;
    view.setUint32(8, hi, false);
    view.setUint32(12, lo, false);
    return iv;
  }

  async function decryptAesCbc(key, iv, bytes) {
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, bytes);
      return new Uint8Array(plain);
    } catch (err) {
      throw makeError('AES-128 segment decryption failed', 'DECRYPT_FAILED', { cause: err });
    }
  }

  async function getAesKey(keyInfo, item, deps, keyCache, attempts = 3) {
    if (!keyInfo || !keyInfo.uri) throw makeError('Encrypted HLS stream missing key URI', 'ENCRYPTED_STREAM');
    if (keyCache.has(keyInfo.uri)) return keyCache.get(keyInfo.uri);
    let keyBytes = null;
    let lastErr = null;
    for (let i = 1; i <= attempts; i++) {
      try {
        const res = await deps.fetchResource(keyInfo.uri, item, {});
        const normalized = normalizeFetchResult(res);
        if (!normalized || normalized.status < 200 || normalized.status >= 300) {
          throw makeError(`Key fetch HTTP ${normalized ? normalized.status : 'error'}`, 'KEY_FETCH_FAILED');
        }
        const bytes = normalized.bytes;
        if (!bytes || bytes.length !== 16) {
          throw makeError('Invalid AES-128 key length', 'KEY_FETCH_FAILED');
        }
        keyBytes = bytes;
        break;
      } catch (err) {
        lastErr = err;
        if (i < attempts) await sleep(150 * i);
      }
    }
    if (!keyBytes) throw lastErr || makeError('AES key fetch failed', 'KEY_FETCH_FAILED');
    const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
    keyCache.set(keyInfo.uri, cryptoKey);
    return cryptoKey;
  }

  function normalizeKeyMethod(keyInfo) {
    if (!keyInfo) return 'NONE';
    const method = String(keyInfo.method || 'NONE').toUpperCase();
    return method;
  }

  function assertSupportedKey(keyInfo) {
    const method = normalizeKeyMethod(keyInfo);
    if (method === 'NONE') return;
    if (method === 'AES-128') {
      if (keyInfo.keyFormat && keyInfo.keyFormat.toLowerCase() !== 'identity') {
        throw makeError(`Encrypted HLS stream uses unsupported KEYFORMAT ${keyInfo.keyFormat} (DRM not supported)`, 'DRM_PROTECTED');
      }
      return;
    }
    if (method === 'SAMPLE-AES' || method === 'SAMPLE-AES-CTR' || method === 'SAMPLE-AES-CENC') {
      throw makeError(`HLS stream is encrypted with ${method} (DRM/DRM-like encryption is not supported; no bypass attempted)`, 'DRM_PROTECTED');
    }
    throw makeError(`HLS stream uses unsupported encryption METHOD=${method}`, 'DRM_PROTECTED');
  }

  function concatChunks(chunks, totalLength) {
    const out = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  async function downloadHlsMediaPlaylist(playlistUrl, playlistText, item, deps, opts = {}) {
    const parsed = U.parseHlsMedia(playlistText, playlistUrl);
    if (parsed.isIframeOnly) {
      throw makeError('I-frame trickplay playlist is not a video stream (ignored)', 'IFRAME_PLAYLIST', { url: playlistUrl });
    }
    if (parsed.segments.length === 0) {
      throw makeError('HLS media playlist contains no segments', 'EMPTY_PLAYLIST', { url: playlistUrl });
    }
    if (!parsed.endList) {
      throw makeError('Live/event HLS playlist without EXT-X-ENDLIST is not supported', 'LIVE_STREAM', { url: playlistUrl });
    }

    const label = opts.label || 'video';
    const keyCache = new Map();
    const wholeCache = new Map();
    const mapCache = new Map();
    const chunks = [];
    let totalLength = 0;
    let firstMapKey = null;
    let currentMapKey = null;
    const missing = [];

    const total = parsed.segments.length;
    for (let idx = 0; idx < total; idx++) {
      const seg = parsed.segments[idx];
      deps.onProgress && deps.onProgress(`Downloading ${label} ${idx + 1}/${total}...`, { phase: 'hls', track: label, current: idx + 1, total });

      try {
        assertSupportedKey(seg.key);

        // EXT-X-MAP initialization segment (fMP4)
        if (seg.map && seg.map.url) {
          const mapKey = `${seg.map.url}|${seg.map.byterange ? (seg.map.byterange.offset || 0) + '@' + seg.map.byterange.length : 'full'}`;
          if (firstMapKey == null) firstMapKey = mapKey;
          if (mapKey !== firstMapKey) {
            throw makeError('HLS discontinuity changes EXT-X-MAP initialization segment (not supported; refusing corrupt output)', 'UNSUPPORTED_MAP_CHANGE');
          }
          if (currentMapKey !== mapKey) {
            let mapBytes;
            if (mapCache.has(mapKey)) {
              mapBytes = mapCache.get(mapKey);
            } else {
              let mapRes;
              if (seg.map.byterange) {
                try {
                  mapRes = await fetchRangeWithRetry(seg.map.url, seg.map.byterange, item, deps, 'segment');
                  mapBytes = mapRes;
                } catch {
                  const full = await fetchBytesWithRetry(seg.map.url, item, deps, { kind: 'segment' });
                  const off = seg.map.byterange.offset || 0;
                  mapBytes = full.bytes.subarray(off, off + seg.map.byterange.length);
                }
              } else {
                mapRes = await fetchBytesWithRetry(seg.map.url, item, deps, { kind: 'segment' });
                mapBytes = mapRes.bytes;
              }
              if (seg.key && normalizeKeyMethod(seg.key) === 'AES-128') {
                const key = await getAesKey(seg.key, item, deps, keyCache);
                const iv = seg.key.iv ? parseHexIv(seg.key.iv) : sequenceIv(seg.sequence);
                mapBytes = await decryptAesCbc(key, iv, mapBytes);
              }
              mapCache.set(mapKey, mapBytes);
            }
            chunks.push(mapBytes);
            totalLength += mapBytes.length;
            currentMapKey = mapKey;
          }
        }

        // Media segment
        let segBytes;
        let segRes = null;
        if (seg.byterange) {
          try {
            segBytes = await fetchRangeWithRetry(seg.url, seg.byterange, item, deps, 'segment', 1);
          } catch {
            let whole = wholeCache.get(seg.url);
            if (!whole) {
              segRes = await fetchBytesWithRetry(seg.url, item, deps, { kind: 'segment' });
              whole = segRes.bytes;
              wholeCache.set(seg.url, whole);
            }
            const off = seg.byterange.offset || 0;
            if (off + seg.byterange.length > whole.length) {
              throw makeError('HLS byte range exceeds segment resource size', 'RANGE_SHORT');
            }
            segBytes = whole.subarray(off, off + seg.byterange.length);
          }
        } else {
          segRes = await fetchBytesWithRetry(seg.url, item, deps, { kind: 'segment' });
          segBytes = segRes.bytes;
        }

        if (!segBytes || segBytes.length === 0) {
          throw makeError('Empty HLS segment', 'EMPTY_SEGMENT');
        }

        if (seg.key && normalizeKeyMethod(seg.key) === 'AES-128') {
          const key = await getAesKey(seg.key, item, deps, keyCache);
          const iv = seg.key.iv ? parseHexIv(seg.key.iv) : sequenceIv(seg.sequence);
          segBytes = await decryptAesCbc(key, iv, segBytes);
        }

        chunks.push(segBytes);
        totalLength += segBytes.length;
      } catch (err) {
        if (err && (err.code === 'DRM_PROTECTED' || err.code === 'UNSUPPORTED_MAP_CHANGE')) {
          throw err;
        }
        missing.push({ index: idx + 1, url: seg.url, error: err && err.message ? err.message : String(err) });
      }
    }

    if (missing.length > 0) {
      const preview = missing.slice(0, 5).map((m) => `#${m.index}`).join(', ');
      throw makeError(
        `HLS ${label} download incomplete: ${missing.length}/${total} segment(s) failed (${preview}${missing.length > 5 ? ', …' : ''}); refusing to save partial video`,
        'MISSING_SEGMENTS',
        { missing }
      );
    }

    const bytes = concatChunks(chunks, totalLength);
    const firstChunk = chunks[0] || new Uint8Array();
    let mime = 'video/mp2t';
    if (firstMapKey != null || U.looksLikeMp4(firstChunk) || U.looksLikeFmp4Segment(firstChunk)) {
      mime = label === 'audio' ? 'audio/mp4' : 'video/mp4';
    } else if (U.looksLikeAdts(firstChunk) && label === 'audio') {
      mime = 'audio/aac';
    }
    return { bytes, mime };
  }

  async function resolveAudioPlaylistToBytes(audioUrl, item, deps) {
    if (isM3u8Url(audioUrl)) {
      let url = audioUrl;
      let res = await fetchValidatedText(url, item, deps);
      // Audio-only media playlists are expected, but handle a master wrapper defensively.
      let guard = 0;
      while (res.text.includes('#EXT-X-STREAM-INF') && guard < 3) {
        const lines = res.text.split(/\r?\n/).map((l) => l.trim());
        let nextUrl = null;
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].startsWith('#EXT-X-I-FRAME-STREAM-INF')) continue;
          if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
            let j = i + 1;
            while (j < lines.length && (!lines[j] || lines[j].startsWith('#'))) j++;
            if (j < lines.length) { nextUrl = U.resolveUrl(url, lines[j]); break; }
          }
        }
        if (!nextUrl) break;
        url = nextUrl;
        res = await fetchValidatedText(url, item, deps);
        guard++;
      }
      return await downloadHlsMediaPlaylist(url, res.text, item, deps, { label: 'audio' });
    }
    const direct = await fetchValidated(audioUrl, item, deps, 'audio');
    return { bytes: direct.bytes, mime: direct.contentType || mimeFromContainer(direct.validation.container) };
  }

  async function resolveHlsToMp4(item, deps) {
    let currentUrl = item.url;
    let textRes = await fetchValidatedText(currentUrl, item, deps);
    let currentText = textRes.text;
    let selectedVariant = null;
    let audioUrl = item.audioUrl && item.audioUrl !== item.url ? item.audioUrl : null;
    let audioFromMasterGroup = false;

    for (let depth = 0; depth < 4; depth++) {
      const master = U.parseHlsMaster(currentText, currentUrl);
      if (!master.isMaster) {
        if (master.sawIframeStream && !currentText.includes('#EXT-X-ENDLIST')) {
          throw makeError('HLS playlist contains only I-frame trickplay streams (not a video)', 'NO_VIDEO_VARIANT', { url: currentUrl });
        }
        break;
      }
      if (master.variants.length === 0) {
        throw makeError(
          master.sawIframeStream
            ? 'HLS master contains only I-frame trickplay playlists (not a video)'
            : 'HLS master contains no usable video variants',
          'NO_VIDEO_VARIANT',
          { url: currentUrl }
        );
      }
      selectedVariant = master.variants[0]; // deterministic: highest resolution, then bandwidth
      const audioRendition = U.selectAudioRendition(master.audioGroups, selectedVariant.audioGroup);
      if (audioRendition && audioRendition.uri) {
        audioUrl = audioRendition.uri;
        audioFromMasterGroup = true;
      }
      currentUrl = selectedVariant.url;
      textRes = await fetchValidatedText(currentUrl, item, deps);
      currentText = textRes.text;
    }

    const media = U.parseHlsMedia(currentText, currentUrl);
    if (media.isIframeOnly) {
      throw makeError('Selected HLS playlist is an I-frame trickplay playlist (not a video)', 'IFRAME_PLAYLIST', { url: currentUrl });
    }

    deps.onProgress && deps.onProgress('Downloading HLS video segments...', { phase: 'hls', track: 'video' });
    const videoDownload = await downloadHlsMediaPlaylist(currentUrl, currentText, item, deps, { label: 'video' });

    let audioDownload = null;
    if (audioUrl) {
      deps.onProgress && deps.onProgress('Downloading HLS audio segments...', { phase: 'hls', track: 'audio' });
      audioDownload = await resolveAudioPlaylistToBytes(audioUrl, item, deps);
    }

    const variantExpectsAudio = selectedVariant && U.hasAudioCodec(selectedVariant.codecs || '');
    const requireAudio = (Boolean(audioDownload) && (audioFromMasterGroup || Boolean(item.audioUrl))) ||
      (Boolean(variantExpectsAudio) && item.hasAudio !== false);
    const muxed = await muxTracksToMp4({
      videoBytes: videoDownload.bytes,
      videoMime: videoDownload.mime,
      audioBytes: audioDownload ? audioDownload.bytes : null,
      audioMime: audioDownload ? audioDownload.mime : null,
      requireVideo: true,
      requireAudio,
      item,
      deps,
      allowFallback: false
    });
    muxed.sourceKind = 'hls';
    muxed.selectedVariant = selectedVariant
      ? { width: selectedVariant.width, height: selectedVariant.height, bandwidth: selectedVariant.bandwidth, label: selectedVariant.label }
      : null;
    return muxed;
  }

  // ---------- DASH ----------

  async function downloadDashStream(stream, item, deps, kind) {
    if (stream.singleFile) {
      if (!stream.url) throw makeError(`DASH ${kind} representation has no URL`, 'DASH_NO_URL');
      deps.onProgress && deps.onProgress(`Downloading DASH ${kind} track...`, { phase: 'dash', track: kind });
      const res = await fetchValidated(stream.url, item, deps, kind);
      return { bytes: res.bytes, mime: stream.mime || res.contentType || (kind === 'audio' ? 'audio/mp4' : 'video/mp4') };
    }

    const chunks = [];
    let totalLength = 0;
    const missing = [];

    if (stream.initUrl) {
      deps.onProgress && deps.onProgress(`Downloading DASH ${kind} init...`, { phase: 'dash', track: kind });
      try {
        let initBytes;
        if (stream.initRange) {
          try {
            initBytes = await fetchRangeWithRetry(stream.initUrl, stream.initRange, item, deps, 'segment');
          } catch {
            const full = await fetchBytesWithRetry(stream.initUrl, item, deps, { kind: 'segment' });
            const off = stream.initRange.offset || 0;
            initBytes = full.bytes.subarray(off, off + stream.initRange.length);
          }
        } else {
          initBytes = (await fetchBytesWithRetry(stream.initUrl, item, deps, { kind: 'segment' })).bytes;
        }
        chunks.push(initBytes);
        totalLength += initBytes.length;
      } catch (err) {
        throw makeError(`DASH ${kind} initialization segment failed: ${err.message || err}`, 'DASH_INIT_FAILED');
      }
    }

    const total = stream.segments.length;
    for (let i = 0; i < total; i++) {
      const seg = stream.segments[i];
      deps.onProgress && deps.onProgress(`Downloading DASH ${kind} ${i + 1}/${total}...`, { phase: 'dash', track: kind, current: i + 1, total });
      try {
        let segBytes;
        if (seg.range) {
          try {
            segBytes = await fetchRangeWithRetry(seg.url, seg.range, item, deps, 'segment', 1);
          } catch {
            const full = await fetchBytesWithRetry(seg.url, item, deps, { kind: 'segment' });
            const off = seg.range.offset || 0;
            if (off + seg.range.length > full.bytes.length) {
              throw makeError('DASH byte range exceeds resource size', 'RANGE_SHORT');
            }
            segBytes = full.bytes.subarray(off, off + seg.range.length);
          }
        } else {
          segBytes = (await fetchBytesWithRetry(seg.url, item, deps, { kind: 'segment' })).bytes;
        }
        chunks.push(segBytes);
        totalLength += segBytes.length;
      } catch (err) {
        missing.push({ index: i + 1, url: seg.url, error: err && err.message ? err.message : String(err) });
      }
    }

    if (missing.length > 0) {
      const preview = missing.slice(0, 5).map((m) => `#${m.index}`).join(', ');
      throw makeError(
        `DASH ${kind} download incomplete: ${missing.length}/${total} segment(s) failed (${preview}${missing.length > 5 ? ', …' : ''}); refusing to save partial video`,
        'MISSING_SEGMENTS',
        { missing }
      );
    }

    return {
      bytes: concatChunks(chunks, totalLength),
      mime: stream.mime || (kind === 'audio' ? 'audio/mp4' : 'video/mp4')
    };
  }

  async function probeRedditAudioCandidates(manifestUrl, item, deps) {
    const candidates = ['DASH_AUDIO_128.mp4', 'DASH_AUDIO_96.mp4', 'DASH_AUDIO_64.mp4', 'DASH_audio.mp4', 'DASH_AUDIO.mp4'];
    let baseDir;
    try {
      baseDir = new URL('./', manifestUrl).href;
    } catch {
      return null;
    }
    for (const name of candidates) {
      const candidateUrl = new URL(name, baseDir).href;
      try {
        // Probe only first byte as specified; treat non-HTML 200/206 with media-ish type as existing.
        const probe = normalizeFetchResult(await deps.fetchResource(candidateUrl, item, {
          headers: { Range: 'bytes=0-0' }
        }));
        if (!probe || probe.status < 200 || probe.status >= 300 || !probe.bytes || probe.bytes.length === 0) continue;
        const ct = String(probe.contentType || '').toLowerCase();
        if (ct.includes('text/html') || ct.includes('application/json')) continue;
        const issue = U.looksLikeHtmlOrChallenge(probe.bytes, probe.contentType);
        if (issue) continue;
        const audio = await fetchValidated(candidateUrl, item, deps, 'audio');
        return { bytes: audio.bytes, mime: audio.contentType || 'audio/mp4' };
      } catch {
        // Try next candidate
      }
    }
    return null;
  }

  async function resolveDashToMp4(item, deps) {
    const manifestUrl = item.dashUrl || item.url;
    if (!manifestUrl) throw makeError('DASH item has no manifest URL', 'DASH_NO_MANIFEST');
    deps.onProgress && deps.onProgress('Reading DASH manifest...', { phase: 'dash-manifest' });
    const manifestRes = await fetchValidatedText(manifestUrl, item, deps);
    const parsed = U.parseDashManifest(manifestRes.text, manifestUrl);
    if (parsed.drm) {
      throw makeError('DASH manifest is DRM-protected (ContentProtection present) — cannot download without DRM bypass', 'DRM_PROTECTED');
    }
    if (!parsed.video || parsed.video.length === 0) {
      throw makeError('DASH manifest has no video representation', 'NO_VIDEO_VARIANT');
    }
    const videoStream = parsed.video[0];
    let audioStream = parsed.audio && parsed.audio.length > 0 ? parsed.audio[0] : null;
    let probedAudio = null;

    const videoDownload = await downloadDashStream(videoStream, item, deps, 'video');

    let audioDownload = null;
    if (audioStream) {
      audioDownload = await downloadDashStream(audioStream, item, deps, 'audio');
    } else if (item.platform === 'reddit' && item.hasAudio !== false) {
      deps.onProgress && deps.onProgress('Probing Reddit audio candidates...', { phase: 'dash-audio-probe' });
      probedAudio = await probeRedditAudioCandidates(manifestUrl, item, deps);
      audioDownload = probedAudio;
      if (!audioDownload && item.hasAudio === true) {
        throw makeError('Reddit video has audio but no audio track was found in the DASH manifest or known audio candidates', 'NO_AUDIO_TRACK');
      }
    } else if (!audioStream && item.hasAudio === true && item.sourcePath !== 'sniffer') {
      throw makeError('DASH manifest has no audio track but source metadata says this video has audio', 'NO_AUDIO_TRACK');
    }

    const requireAudio = Boolean(audioDownload);
    const muxed = await muxTracksToMp4({
      videoBytes: videoDownload.bytes,
      videoMime: videoDownload.mime,
      audioBytes: audioDownload ? audioDownload.bytes : null,
      audioMime: audioDownload ? audioDownload.mime : null,
      requireVideo: true,
      requireAudio,
      item,
      deps,
      allowFallbackTracks: true
    });
    muxed.sourceKind = 'dash';
    muxed.selectedVariant = {
      width: videoStream.width || null,
      height: videoStream.height || null,
      bandwidth: videoStream.bandwidth || null,
      label: videoStream.height ? `${videoStream.height}p` : (videoStream.bandwidth ? `${Math.round(videoStream.bandwidth / 1000)}k` : 'DASH')
    };
    return muxed;
  }

  // ---------- Separate tracks (Meta/Threads DASH BaseURL pairs etc.) ----------

  async function resolveSeparateTracksToMp4(item, deps) {
    if (!item.audioUrl) throw makeError('Separate-track item has no audio URL', 'NO_AUDIO_URL');
    const videoRes = await fetchValidated(item.url, item, deps, 'video');
    let audioDownload;
    if (isM3u8Url(item.audioUrl)) {
      audioDownload = await resolveAudioPlaylistToBytes(item.audioUrl, item, deps);
    } else {
      const audioRes = await fetchValidated(item.audioUrl, item, deps, 'audio');
      audioDownload = { bytes: audioRes.bytes, mime: audioRes.contentType || 'audio/mp4' };
    }
    const muxed = await muxTracksToMp4({
      videoBytes: videoRes.bytes,
      videoMime: videoRes.contentType || mimeFromContainer(videoRes.validation.container),
      audioBytes: audioDownload.bytes,
      audioMime: audioDownload.mime,
      requireVideo: true,
      requireAudio: true,
      item,
      deps,
      allowFallbackTracks: true
    });
    muxed.sourceKind = 'separate-tracks';
    return muxed;
  }

  // ---------- Mediabunny mux / inspect ----------

  async function getMediabunny() {
    const M = root.Mediabunny || (typeof Mediabunny !== 'undefined' ? Mediabunny : null);
    if (!M) throw makeError('Mediabunny library is not loaded in the gallery page', 'MUX_UNAVAILABLE');
    return M;
  }

  async function inspectTracks(bytes, mime) {
    const M = await getMediabunny();
    const input = new M.Input({
      source: new M.BlobSource(new Blob([bytes], { type: mime || 'video/mp4' })),
      formats: M.ALL_FORMATS
    });
    let videoTrack = null;
    let audioTrack = null;
    try {
      videoTrack = await input.getPrimaryVideoTrack();
    } catch (err) {
      throw makeError(`Could not parse downloaded video container: ${err.message || err}`, 'UNREADABLE_MEDIA');
    }
    try {
      audioTrack = await input.getPrimaryAudioTrack();
    } catch {
      audioTrack = null;
    }
    return { input, hasVideo: Boolean(videoTrack), hasAudio: Boolean(audioTrack), videoTrack, audioTrack };
  }

  async function muxTracksToMp4(opts) {
    const { videoBytes, videoMime, audioBytes, audioMime, requireVideo, requireAudio, allowFallbackTracks } = opts;
    if (!videoBytes || videoBytes.length === 0) throw makeError('No video data to mux', 'NO_VIDEO_DATA');
    const M = await getMediabunny();

    let videoInput;
    let videoTrack;
    try {
      videoInput = new M.Input({
        source: new M.BlobSource(new Blob([videoBytes], { type: videoMime || 'video/mp4' })),
        formats: M.ALL_FORMATS
      });
      videoTrack = await videoInput.getPrimaryVideoTrack();
    } catch (err) {
      throw makeError(`Could not parse downloaded video container: ${err.message || err}`, 'UNREADABLE_MEDIA');
    }
    if (!videoTrack) {
      throw makeError('Downloaded stream contains no video track (refusing to save audio-only/I-frame output)', 'NO_VIDEO_TRACK');
    }

    let audioInput = videoInput;
    let audioTrack = null;
    if (audioBytes && audioBytes.length > 0) {
      try {
        audioInput = new M.Input({
          source: new M.BlobSource(new Blob([audioBytes], { type: audioMime || 'audio/mp4' })),
          formats: M.ALL_FORMATS
        });
        audioTrack = await audioInput.getPrimaryAudioTrack();
      } catch (err) {
        throw makeError(`Could not parse downloaded audio track: ${err.message || err}`, 'UNREADABLE_AUDIO');
      }
      if (!audioTrack) {
        throw makeError('Separate audio track contains no decodable audio samples', 'NO_AUDIO_TRACK');
      }
    } else {
      try {
        audioTrack = await videoInput.getPrimaryAudioTrack();
      } catch {
        audioTrack = null;
      }
    }
    if (requireAudio && !audioTrack) {
      throw makeError('Expected audio track but none was found in the downloaded stream', 'NO_AUDIO_TRACK');
    }

    const target = new M.BufferTarget();
    const output = new M.Output({
      format: new M.Mp4OutputFormat(),
      target
    });
    const videoSource = new M.EncodedVideoPacketSource(videoTrack.codec);
    let audioSource = null;
    if (audioTrack) {
      audioSource = new M.EncodedAudioPacketSource(audioTrack.codec);
    }
    output.addVideoTrack(videoSource);
    if (audioSource) output.addAudioTrack(audioSource);

    try {
      await output.start();

      const vMeta = { decoderConfig: await videoTrack.getDecoderConfig() };
      const vSink = new M.EncodedPacketSink(videoTrack);
      let firstVideo = true;
      for await (const packet of vSink.packets()) {
        await videoSource.add(packet, firstVideo ? vMeta : undefined);
        firstVideo = false;
      }
      if (firstVideo) throw makeError('Video track contains no encoded packets', 'EMPTY_VIDEO_TRACK');

      if (audioSource && audioTrack) {
        const aMeta = { decoderConfig: await audioTrack.getDecoderConfig() };
        const aSink = new M.EncodedPacketSink(audioTrack);
        let firstAudio = true;
        for await (const packet of aSink.packets()) {
          await audioSource.add(packet, firstAudio ? aMeta : undefined);
          firstAudio = false;
        }
        if (firstAudio) throw makeError('Audio track contains no encoded packets', 'EMPTY_AUDIO_TRACK');
      }

      await output.finalize();
    } catch (err) {
      if (err && err.code) throw err;
      const muxErr = makeError(`Muxing failed: ${err.message || err}`, 'MUX_FAILED');
      if (allowFallbackTracks && audioBytes && UtilsLooksLikeMp4(videoBytes) && UtilsLooksLikeMp4(audioBytes)) {
        muxErr.fallbackTracks = { videoBytes, videoMime, audioBytes, audioMime };
      }
      throw muxErr;
    }

    if (!target.buffer || target.buffer.byteLength === 0) {
      throw makeError('Mediabunny produced an empty output buffer', 'EMPTY_OUTPUT');
    }
    const outBytes = new Uint8Array(target.buffer);
    if (!U.looksLikeMp4(outBytes)) {
      throw makeError('Muxed output is not a valid MP4 (missing ftyp)', 'INVALID_OUTPUT');
    }
    return {
      blob: new Blob([outBytes], { type: 'video/mp4' }),
      bytes: outBytes,
      mime: 'video/mp4',
      ext: 'mp4',
      hasVideo: true,
      hasAudio: Boolean(audioTrack)
    };
  }

  function UtilsLooksLikeMp4(bytes) {
    return U.looksLikeMp4(bytes);
  }

  // ---------- Direct / progressive ----------

  async function resolveDirectToOutput(item, deps) {
    deps.onProgress && deps.onProgress('Fetching video file...', { phase: 'direct' });
    const res = await fetchValidated(item.url, item, deps, 'video');
    const container = res.validation.container;

    if (container === 'mp4' || container === 'webm') {
      const mime = res.contentType && /^video\//i.test(res.contentType.split(';')[0].trim())
        ? res.contentType.split(';')[0].trim()
        : (container === 'webm' ? 'video/webm' : 'video/mp4');
      let inspected;
      try {
        inspected = await inspectTracks(res.bytes, mime);
      } catch (err) {
        throw makeError(`Downloaded ${container.toUpperCase()} could not be parsed: ${err.message || err}`, 'UNREADABLE_MEDIA');
      }
      if (!inspected.hasVideo) {
        throw makeError('Downloaded file contains no video track (refusing to save audio-only file)', 'NO_VIDEO_TRACK');
      }
      return {
        blob: new Blob([res.bytes], { type: mime }),
        bytes: res.bytes,
        mime,
        ext: container,
        hasVideo: true,
        hasAudio: inspected.hasAudio,
        sourceKind: 'direct'
      };
    }

    if (container === 'ts') {
      return await muxTracksToMp4({
        videoBytes: res.bytes,
        videoMime: 'video/mp2t',
        audioBytes: null,
        requireVideo: true,
        requireAudio: false,
        item,
        deps,
        allowFallbackTracks: false
      });
    }

    throw makeError('Unrecognized video container', 'BAD_MAGIC');
  }

  // ---------- Entry ----------

  async function prepareMedia(item, deps) {
    if (!item || !item.url) throw makeError('Item has no downloadable URL', 'NO_URL');
    const streamType = String(item.streamType || '').toLowerCase();
    const isHls = streamType === 'hls' || isM3u8Url(item.url);
    const isDash = streamType === 'dash' || isMpdUrl(item.url) || Boolean(item.dashUrl && (isMpdUrl(item.url) || streamType === 'dash'));

    if (isHls && !isMpdUrl(item.url)) {
      return await resolveHlsToMp4(item, deps);
    }
    if (isDash) {
      return await resolveDashToMp4(item, deps);
    }
    if (item.audioUrl) {
      return await resolveSeparateTracksToMp4(item, deps);
    }
    return await resolveDirectToOutput(item, deps);
  }

  root.MediaCollectorPipeline = {
    prepareMedia,
    inspectTracks,
    muxTracksToMp4,
    isM3u8Url,
    isMpdUrl
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
