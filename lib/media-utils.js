// ============================================
// Media Collector — shared parsing / validation utilities
// Pure functions, usable in browser (global MediaCollectorUtils) and Node (module.exports)
// ============================================
(function (root, factory) {
  if (typeof module === 'object' && module.exports && typeof window === 'undefined') {
    module.exports = factory();
  } else {
    root.MediaCollectorUtils = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VIDEO_CODEC_RE = /(avc1|avc3|hvc1|hev1|vp0?8|vp0?9|av01|vvc1|mp4v)/i;
  const AUDIO_CODEC_RE = /(mp4a|opus|ac-3|ec-3|flac|mp3|vorbis)/i;

  function parseAttributeList(input) {
    const attrs = {};
    const str = String(input || '');
    const re = /([A-Za-z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = re.exec(str))) {
      let val = m[2].trim();
      if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
      attrs[m[1].toUpperCase()] = val;
    }
    return attrs;
  }

  function resolveUrl(baseUrl, relativeUrl) {
    try {
      return new URL(relativeUrl, baseUrl).href;
    } catch {
      return relativeUrl;
    }
  }

  function parseByteRange(str) {
    if (!str) return null;
    const m = String(str).trim().match(/^(\d+)(?:@(\d+))?$/);
    if (!m) return null;
    const length = parseInt(m[1], 10);
    const offset = m[2] != null ? parseInt(m[2], 10) : null;
    if (!Number.isFinite(length) || length <= 0) return null;
    return { length, offset };
  }

  function hasAudioCodec(codecs) {
    return AUDIO_CODEC_RE.test(String(codecs || ''));
  }

  function hasVideoCodec(codecs) {
    return VIDEO_CODEC_RE.test(String(codecs || ''));
  }

  // ---------- HLS ----------

  function parseHlsMaster(text, baseUrl) {
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim());
    const audioGroups = {};
    const variants = [];
    let sawIframeStream = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;

      if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF')) {
        // I-frame trickplay playlists are never video items. Ignore completely.
        sawIframeStream = true;
        continue;
      }

      if (line.startsWith('#EXT-X-MEDIA')) {
        const attrs = parseAttributeList(line.slice(line.indexOf(':') + 1));
        if ((attrs.TYPE || '').toUpperCase() !== 'AUDIO') continue;
        const groupId = attrs['GROUP-ID'];
        if (!groupId) continue;
        const rendition = {
          groupId,
          uri: attrs.URI ? resolveUrl(baseUrl, attrs.URI) : null,
          rawUri: attrs.URI || null,
          name: attrs.NAME || null,
          language: attrs.LANGUAGE || null,
          isDefault: String(attrs.DEFAULT || '').toUpperCase() === 'YES',
          autoselect: String(attrs.AUTOSELECT || '').toUpperCase() === 'YES',
          channels: attrs.CHANNELS || null,
          bandwidth: parseInt(attrs.BANDWIDTH || '0', 10) || 0
        };
        if (!audioGroups[groupId]) audioGroups[groupId] = [];
        audioGroups[groupId].push(rendition);
        continue;
      }

      if (line.startsWith('#EXT-X-STREAM-INF')) {
        const attrs = parseAttributeList(line.slice(line.indexOf(':') + 1));
        const codecs = attrs.CODECS || '';
        // Skip audio-only variants (some manifests expose them as STREAM-INF)
        if (codecs && AUDIO_CODEC_RE.test(codecs) && !VIDEO_CODEC_RE.test(codecs)) {
          continue;
        }
        let j = i + 1;
        while (j < lines.length && (!lines[j] || lines[j].startsWith('#'))) j++;
        if (j >= lines.length) continue;
        const rawUri = lines[j];
        i = j;

        const resMatch = (attrs.RESOLUTION || '').match(/^(\d+)x(\d+)$/i);
        const width = resMatch ? parseInt(resMatch[1], 10) : 0;
        const height = resMatch ? parseInt(resMatch[2], 10) : 0;
        const bandwidth = parseInt(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0;
        const label = height ? `${height}p` : (bandwidth ? `${Math.round(bandwidth / 1000)}k` : 'HLS');

        variants.push({
          url: resolveUrl(baseUrl, rawUri),
          rawUri,
          label,
          width,
          height,
          bandwidth,
          codecs,
          audioGroup: attrs.AUDIO || null,
          frameRate: attrs['FRAME-RATE'] ? parseFloat(attrs['FRAME-RATE']) : null
        });
      }
    }

    // Deterministic selection: resolution desc, then bandwidth desc, then URL asc
    variants.sort((a, b) =>
      (b.height || 0) - (a.height || 0) ||
      (b.bandwidth || 0) - (a.bandwidth || 0) ||
      (a.url < b.url ? -1 : a.url > b.url ? 1 : 0)
    );

    return {
      isMaster: lines.some((l) => l.startsWith('#EXT-X-STREAM-INF')),
      sawIframeStream,
      variants,
      audioGroups
    };
  }

  function selectAudioRendition(audioGroups, audioGroupAttr) {
    if (!audioGroups || !audioGroupAttr) return null;
    const groupIds = String(audioGroupAttr).split(',').map((s) => s.trim()).filter(Boolean);
    for (const gid of groupIds) {
      const list = audioGroups[gid];
      if (!Array.isArray(list)) continue;
      const withUri = list.filter((r) => r && r.uri);
      if (withUri.length === 0) continue;
      // Prefer DEFAULT=YES, then AUTOSELECT=YES, preserving manifest order for determinism.
      const def = withUri.find((r) => r.isDefault);
      if (def) return def;
      const auto = withUri.find((r) => r.autoselect);
      if (auto) return auto;
      return withUri[0];
    }
    return null;
  }

  function parseHlsMedia(text, baseUrl) {
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim());
    const result = {
      isMedia: true,
      endList: false,
      isIframeOnly: false,
      targetDuration: null,
      mediaSequence: 0,
      segments: []
    };

    let currentKey = null;
    let currentMap = null;
    let pendingByterange = null;
    let pendingDuration = null;
    let discontinuity = false;
    let sequence = 0;
    let sawSequence = false;
    let lastEnd = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;

      if (line.startsWith('#EXT-X-I-FRAMES-ONLY')) {
        result.isIframeOnly = true;
        continue;
      }
      if (line.startsWith('#EXT-X-ENDLIST')) { result.endList = true; continue; }
      if (line.startsWith('#EXT-X-TARGETDURATION:')) {
        result.targetDuration = parseFloat(line.slice(line.indexOf(':') + 1));
        continue;
      }
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        result.mediaSequence = parseInt(line.slice(line.indexOf(':') + 1), 10) || 0;
        sequence = result.mediaSequence;
        sawSequence = true;
        continue;
      }
      if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE')) continue;
      if (line.startsWith('#EXT-X-DISCONTINUITY')) { discontinuity = true; continue; }
      if (line.startsWith('#EXT-X-KEY:')) {
        const attrs = parseAttributeList(line.slice(line.indexOf(':') + 1));
        const method = String(attrs.METHOD || 'NONE').toUpperCase();
        if (method === 'NONE') {
          currentKey = null;
        } else {
          currentKey = {
            method,
            uri: attrs.URI ? resolveUrl(baseUrl, attrs.URI) : null,
            iv: attrs.IV || null,
            keyFormat: attrs.KEYFORMAT || null
          };
        }
        continue;
      }
      if (line.startsWith('#EXT-X-MAP:')) {
        const attrs = parseAttributeList(line.slice(line.indexOf(':') + 1));
        if (attrs.URI) {
          currentMap = {
            url: resolveUrl(baseUrl, attrs.URI),
            byterange: attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE) : null
          };
        }
        continue;
      }
      if (line.startsWith('#EXT-X-BYTERANGE:')) {
        pendingByterange = parseByteRange(line.slice(line.indexOf(':') + 1));
        continue;
      }
      if (line.startsWith('#EXTINF:')) {
        const m = line.slice(line.indexOf(':') + 1).match(/^\s*([\d.]+)/);
        pendingDuration = m ? parseFloat(m[1]) : null;
        continue;
      }
      if (line.startsWith('#')) continue;

      // URI line -> segment
      if (!sawSequence) {
        sequence = result.mediaSequence;
        sawSequence = true;
      }
      let byterange = pendingByterange;
      if (byterange && byterange.offset == null) {
        byterange = { length: byterange.length, offset: lastEnd };
      }
      if (byterange) lastEnd = (byterange.offset || 0) + byterange.length;

      result.segments.push({
        url: resolveUrl(baseUrl, line),
        duration: pendingDuration,
        sequence,
        key: currentKey,
        map: currentMap,
        byterange,
        discontinuity
      });
      sequence++;
      pendingByterange = null;
      pendingDuration = null;
      discontinuity = false;
    }

    return result;
  }

  // ---------- DASH ----------

  function parseMpdDuration(str) {
    if (!str) return 0;
    const m = String(str).match(/^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
    if (!m) return 0;
    const years = parseFloat(m[1] || '0') || 0;
    const months = parseFloat(m[2] || '0') || 0;
    const days = parseFloat(m[3] || '0') || 0;
    const hours = parseFloat(m[4] || '0') || 0;
    const mins = parseFloat(m[5] || '0') || 0;
    const secs = parseFloat(m[6] || '0') || 0;
    return (years * 365 * 24 * 3600) + (months * 30 * 24 * 3600) + (days * 86400) + (hours * 3600) + (mins * 60) + secs;
  }

  function localName(el) {
    return String((el && (el.localName || el.nodeName)) || '').split(':').pop().toLowerCase();
  }

  function directChildren(el, name) {
    if (!el || !el.children) return [];
    const target = name.toLowerCase();
    const out = [];
    for (let i = 0; i < el.children.length; i++) {
      const c = el.children[i];
      if (localName(c) === target) out.push(c);
    }
    return out;
  }

  function firstChild(el, name) {
    return directChildren(el, name)[0] || null;
  }

  function allDescendants(el, name) {
    if (!el || !el.getElementsByTagName) return [];
    const target = name.toLowerCase();
    const out = [];
    const all = el.getElementsByTagName('*');
    for (let i = 0; i < all.length; i++) {
      if (localName(all[i]) === target) out.push(all[i]);
    }
    return out;
  }

  function baseUrlOf(el, parentBase) {
    const baseEl = firstChild(el, 'BaseURL');
    if (!baseEl) return parentBase;
    const txt = String(baseEl.textContent || '').trim();
    if (!txt) return parentBase;
    return resolveUrl(parentBase, txt);
  }

  function parseDashRange(str) {
    if (!str) return null;
    const m = String(str).match(/^(\d+)-(\d+)$/);
    if (!m) return null;
    const start = parseInt(m[1], 10);
    const end = parseInt(m[2], 10);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
    return { offset: start, length: end - start + 1 };
  }

  function fillTemplate(template, vars) {
    let out = String(template || '');
    out = out.replace(/\$\$/g, '$');
    out = out.replace(/\$(RepresentationID|Number|Bandwidth|Time)(?:%0?(\d+)d)?\$/g, (_m, key, width) => {
      const val = vars[key] != null ? String(vars[key]) : '';
      if (width) return val.padStart(parseInt(width, 10), '0');
      return val;
    });
    return out;
  }

  function parseDashManifest(xmlText, manifestUrl) {
    if (typeof DOMParser === 'undefined') {
      throw new Error('DOMParser is not available in this environment');
    }
    const text = String(xmlText || '').replace(/^\uFEFF/, '').trim();
    if (!text) throw new Error('Empty DASH manifest');
    const parser = new DOMParser();
    const doc = parser.parseFromString(text, 'application/xml');
    const parseError = doc.querySelector && doc.querySelector('parsererror');
    if (parseError) throw new Error('Invalid DASH manifest XML');

    const mpd = doc.documentElement && localName(doc.documentElement) === 'mpd' ? doc.documentElement : allDescendants(doc, 'MPD')[0];
    if (!mpd) throw new Error('DASH manifest missing MPD element');

    const drmNodes = allDescendants(mpd, 'ContentProtection');
    const drm = drmNodes.length > 0;
    const totalDuration = parseMpdDuration(mpd.getAttribute('mediaPresentationDuration') || '');
    const mpdBase = baseUrlOf(mpd, manifestUrl);
    const periods = directChildren(mpd, 'Period');
    if (periods.length > 1) {
      throw new Error('Multi-period DASH manifests are not supported (refusing partial output)');
    }
    const period = periods[0] || mpd;
    const periodBase = baseUrlOf(period, mpdBase);
    const periodDuration = parseMpdDuration(period.getAttribute('duration') || '') || totalDuration;

    const videoStreams = [];
    const audioStreams = [];

    const adaptationSets = directChildren(period, 'AdaptationSet');
    for (const as of adaptationSets) {
      const asBase = baseUrlOf(as, periodBase);
      const asType = String(as.getAttribute('contentType') || as.getAttribute('mimeType') || '').toLowerCase();
      const asCodecs = String(as.getAttribute('codecs') || '').toLowerCase();
      const asTemplate = firstChild(as, 'SegmentTemplate');
      const asList = firstChild(as, 'SegmentList');
      const asBaseSeg = firstChild(as, 'SegmentBase');

      const reps = directChildren(as, 'Representation');
      for (const rep of reps) {
        const repBase = baseUrlOf(rep, asBase);
        const mime = String(rep.getAttribute('mimeType') || as.getAttribute('mimeType') || '').toLowerCase();
        const codecs = String(rep.getAttribute('codecs') || asCodecs || '').toLowerCase();
        const bandwidth = parseInt(rep.getAttribute('bandwidth') || '0', 10) || 0;
        const width = parseInt(rep.getAttribute('width') || '0', 10) || 0;
        const height = parseInt(rep.getAttribute('height') || '0', 10) || 0;
        const id = rep.getAttribute('id') || '';
        const repId = String(id);

        let kind = null;
        if (asType.startsWith('video') || mime.startsWith('video') || height > 0 || hasVideoCodec(codecs)) kind = 'video';
        else if (asType.startsWith('audio') || mime.startsWith('audio') || hasAudioCodec(codecs)) kind = 'audio';
        else if (asType) kind = asType;
        if (kind !== 'video' && kind !== 'audio') continue;

        const repTemplate = firstChild(rep, 'SegmentTemplate');
        const template = repTemplate || asTemplate;
        const repList = firstChild(rep, 'SegmentList');
        const segList = repList || asList || asBaseSeg;
        const segBase = firstChild(rep, 'SegmentBase') || asBaseSeg;
        const stream = {
          type: kind,
          id: repId,
          bandwidth,
          width,
          height,
          codecs,
          mime,
          baseUrl: repBase,
          singleFile: false,
          initUrl: null,
          initRange: null,
          segments: []
        };

        if (template) {
          const attrs = {};
          const templateAttrs = ['media', 'initialization', 'startNumber', 'duration', 'timescale', 'presentationTimeOffset'];
          // AdaptationSet-level template first, then Representation-level overrides.
          if (asTemplate) {
            for (const a of templateAttrs) {
              if (asTemplate.getAttribute(a) != null) attrs[a] = asTemplate.getAttribute(a);
            }
          }
          if (repTemplate) {
            for (const a of templateAttrs) {
              if (repTemplate.getAttribute(a) != null) attrs[a] = repTemplate.getAttribute(a);
            }
          }
          if (!asTemplate && !repTemplate) {
            for (const a of templateAttrs) {
              if (template.getAttribute(a) != null) attrs[a] = template.getAttribute(a);
            }
          }

          const mediaTemplate = attrs.media || '';
          const initTemplate = attrs.initialization || '';
          const startNumber = parseInt(attrs.startNumber || '1', 10) || 1;
          const timescale = parseInt(attrs.timescale || '1', 10) || 1;
          const segDuration = parseFloat(attrs.duration || '0') || 0;
          const repVars = { RepresentationID: repId, Bandwidth: bandwidth };

          let timelineEl = null;
          for (const tpl of [repTemplate, asTemplate]) {
            if (!tpl || timelineEl || !tpl.getElementsByTagName) continue;
            timelineEl = Array.from(tpl.getElementsByTagName('*')).find((e) => localName(e) === 'segmenttimeline') || null;
          }

          if (initTemplate) {
            stream.initUrl = resolveUrl(repBase, fillTemplate(initTemplate, { ...repVars, Number: startNumber, Time: 0 }));
          }

          if (!mediaTemplate) {
            throw new Error('DASH SegmentTemplate is missing media template');
          }

          if (timelineEl) {
            const sEls = directChildren(timelineEl, 'S');
            let time = 0;
            let number = startNumber;
            for (let si = 0; si < sEls.length; si++) {
              const s = sEls[si];
              if (s.hasAttribute('t')) time = parseInt(s.getAttribute('t'), 10) || 0;
              const d = parseInt(s.getAttribute('d'), 10) || 0;
              if (!d) continue;
              let repeat = parseInt(s.getAttribute('r') || '0', 10);
              if (!Number.isFinite(repeat)) repeat = 0;
              if (repeat < 0) {
                const nextS = sEls[si + 1];
                let endTime = null;
                if (nextS && nextS.hasAttribute('t')) endTime = parseInt(nextS.getAttribute('t'), 10);
                else if (periodDuration > 0) endTime = Math.ceil(periodDuration * timescale);
                if (endTime != null && endTime > time) repeat = Math.max(0, Math.ceil((endTime - time) / d) - 1);
                else repeat = 0;
              }
              for (let r = 0; r <= repeat; r++) {
                stream.segments.push({
                  url: resolveUrl(repBase, fillTemplate(mediaTemplate, { ...repVars, Number: number, Time: time })),
                  number,
                  time
                });
                number++;
                time += d;
              }
            }
          } else if (segDuration > 0 && periodDuration > 0) {
            const count = Math.ceil((periodDuration * timescale) / segDuration);
            let time = 0;
            let number = startNumber;
            for (let i = 0; i < count; i++) {
              stream.segments.push({
                url: resolveUrl(repBase, fillTemplate(mediaTemplate, { ...repVars, Number: number, Time: time })),
                number,
                time
              });
              number++;
              time += segDuration;
            }
          } else {
            throw new Error('DASH SegmentTemplate has no SegmentTimeline or duration info');
          }
        } else if (segList) {
          const initEl = firstChild(segList, 'Initialization');
          if (initEl) {
            const initSource = initEl.getAttribute('sourceURL');
            stream.initUrl = initSource ? resolveUrl(repBase, initSource) : repBase;
            stream.initRange = parseDashRange(initEl.getAttribute('range'));
          }
          const segUrlEls = directChildren(segList, 'SegmentURL');
          for (const su of segUrlEls) {
            const media = su.getAttribute('media');
            const url = media ? resolveUrl(repBase, media) : repBase;
            const range = parseDashRange(su.getAttribute('mediaRange'));
            stream.segments.push({ url, range });
          }
          if (stream.segments.length === 0) {
            throw new Error('DASH SegmentList has no SegmentURL entries');
          }
        } else {
          // SegmentBase / plain BaseURL: representation points to a single file (video-only/audio-only)
          if (!repBase) throw new Error('DASH Representation has no BaseURL');
          stream.singleFile = true;
          stream.url = repBase;
        }

        stream.hasSegBase = Boolean(segBase);
        if (kind === 'video') videoStreams.push(stream);
        else audioStreams.push(stream);
      }
    }

    videoStreams.sort((a, b) =>
      (b.height - a.height) || (b.width - a.width) || (b.bandwidth - a.bandwidth) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
    audioStreams.sort((a, b) =>
      (b.bandwidth - a.bandwidth) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );

    return {
      drm,
      duration: totalDuration || periodDuration || null,
      video: videoStreams,
      audio: audioStreams
    };
  }

  // ---------- Validation / byte sniffing ----------

  function asciiHead(bytes, max) {
    if (!bytes) return '';
    const len = Math.min(bytes.length, max || 512);
    let out = '';
    for (let i = 0; i < len; i++) {
      const c = bytes[i];
      out += (c >= 32 && c <= 126) ? String.fromCharCode(c) : (c === 10 || c === 13 || c === 9 ? ' ' : '\u0000');
    }
    return out;
  }

  function trimmedHeadLower(bytes, max) {
    let head = asciiHead(bytes, max || 512);
    // Skip BOM / leading whitespace
    head = head.replace(/^\uFEFF/, '').trimStart().toLowerCase();
    return head;
  }

  function looksLikeHtmlOrChallenge(bytes, contentType) {
    const ct = String(contentType || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/xhtml')) return 'HTML response';
    if (ct.includes('application/json')) return 'JSON response instead of media';
    const head = trimmedHeadLower(bytes, 512);
    if (!head) return null;
    if (
      head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<head') ||
      head.startsWith('<body') || head.startsWith('<script') || head.startsWith('<?xml') && head.includes('<html')
    ) {
      return 'HTML/XML document instead of media';
    }
    if (head.startsWith('{') || head.startsWith('[')) {
      return 'JSON/challenge payload instead of media';
    }
    if (
      head.includes('access denied') || head.includes('captcha') ||
      head.includes('cf-challenge') || head.includes('challenge-platform')
    ) {
      return 'Challenge/blocked page instead of media';
    }
    return null;
  }

  function looksLikeMp4(bytes) {
    if (!bytes || bytes.length < 12) return false;
    const tag = (off) => String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
    if (tag(4) === 'ftyp') return true;
    if (tag(4) === 'styp') return true;
    // Some fragmented segments start with moof/sidx; full files normally have ftyp.
    // Scan first 64 bytes for a valid ftyp box as a tolerant fallback.
    const limit = Math.min(bytes.length - 8, 64);
    for (let i = 0; i <= limit; i++) {
      if (tag(i + 4) === 'ftyp') {
        const size = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
        if (size >= 8 && size <= 4096) return true;
      }
    }
    return false;
  }

  function looksLikeFmp4Segment(bytes) {
    if (!bytes || bytes.length < 8) return false;
    const tag = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    return ['styp', 'sidx', 'moof', 'mdat', 'ftyp', 'moov'].includes(tag);
  }

  function looksLikeWebm(bytes) {
    if (!bytes || bytes.length < 4) return false;
    return bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3;
  }

  function looksLikeTs(bytes) {
    if (!bytes || bytes.length < 188) return false;
    // Sync byte 0x47 every 188 bytes
    if (bytes[0] !== 0x47) return false;
    if (bytes.length >= 189 && bytes[188] !== 0x47) return false;
    return true;
  }

  function looksLikeAdts(bytes) {
    if (!bytes || bytes.length < 2) return false;
    return bytes[0] === 0xFF && (bytes[1] & 0xF0) === 0xF0;
  }

  function looksLikeId3(bytes) {
    return bytes && bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
  }

  function validateMediaResponse(opts) {
    const bytes = opts && opts.bytes;
    const contentType = String((opts && opts.contentType) || '').toLowerCase();
    const status = opts && opts.status != null ? opts.status : 200;
    const kind = (opts && opts.kind) || 'video';
    const contentLength = opts && Number.isFinite(opts.contentLength) ? opts.contentLength : null;

    if (status < 200 || status >= 300) {
      return { ok: false, reason: `HTTP ${status} response instead of media`, code: 'HTTP_STATUS', status };
    }
    if (!bytes || bytes.length === 0) {
      return { ok: false, reason: 'Empty response body', code: 'EMPTY' };
    }
    const ct = contentType.split(';')[0].trim();
    if (ct.includes('text/html') || ct.includes('application/xhtml')) {
      return { ok: false, reason: `HTML response (content-type ${ct})`, code: 'HTML_RESPONSE' };
    }
    if (ct.includes('application/json') || ct === 'text/json') {
      return { ok: false, reason: `JSON response (content-type ${ct})`, code: 'JSON_RESPONSE' };
    }
    if (kind !== 'segment') {
      const textIssue = looksLikeHtmlOrChallenge(bytes, contentType);
      if (textIssue) {
        return { ok: false, reason: textIssue, code: /HTML/i.test(textIssue) ? 'HTML_RESPONSE' : 'CHALLENGE' };
      }
      if (ct.startsWith('text/')) {
        return { ok: false, reason: `Text response (content-type ${ct}) instead of media`, code: 'TEXT_RESPONSE' };
      }
    } else {
      // Segments: reject HTML-ish payloads but allow TS/fMP4 binary without strict type
      if (ct.includes('text/html') || ct.includes('application/json')) {
        return { ok: false, reason: `HTML/JSON segment response`, code: 'HTML_RESPONSE' };
      }
    }

    if (kind !== 'segment' && contentLength != null && status === 200 && !opts.contentEncoding) {
      if (bytes.length + 16 < contentLength) {
        return { ok: false, reason: `Truncated response (${bytes.length} of ${contentLength} bytes)`, code: 'TRUNCATED' };
      }
    }

    if (kind === 'video') {
      const isMp4 = looksLikeMp4(bytes);
      const isWebm = looksLikeWebm(bytes);
      const isTs = looksLikeTs(bytes);
      if (isMp4) return { ok: true, container: 'mp4', contentType: ct, size: bytes.length };
      if (isWebm) return { ok: true, container: 'webm', contentType: ct, size: bytes.length };
      if (isTs) return { ok: true, container: 'ts', contentType: ct, size: bytes.length };
      return { ok: false, reason: 'Response is not a valid MP4/WebM/TS video (missing ftyp/EBML/TS sync bytes)', code: 'BAD_MAGIC' };
    }

    if (kind === 'audio') {
      if (looksLikeMp4(bytes) || looksLikeAdts(bytes) || looksLikeId3(bytes) || looksLikeWebm(bytes) || looksLikeTs(bytes) || looksLikeFmp4Segment(bytes)) {
        return { ok: true, container: looksLikeMp4(bytes) ? 'mp4' : (looksLikeAdts(bytes) ? 'aac' : 'other'), contentType: ct, size: bytes.length };
      }
      // Some audio-only DASH tracks are mp4 with ftyp; anything else must fail.
      return { ok: false, reason: 'Response is not a valid audio track (missing MP4/AAC/TS header)', code: 'BAD_MAGIC' };
    }

    if (kind === 'segment') {
      if (looksLikeHtmlOrChallenge(bytes, contentType) && bytes.length < 4096) {
        return { ok: false, reason: 'HTML/JSON challenge returned for media segment', code: 'HTML_RESPONSE' };
      }
      return { ok: true, container: looksLikeMp4(bytes) || looksLikeFmp4Segment(bytes) ? 'mp4' : (looksLikeTs(bytes) ? 'ts' : 'binary'), contentType: ct, size: bytes.length };
    }

    return { ok: true, container: 'binary', contentType: ct, size: bytes.length };
  }

  function validateManifestText(text, contentType) {
    const ct = String(contentType || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/xhtml')) {
      return { ok: false, reason: `HTML response instead of manifest (content-type ${ct})` };
    }
    const trimmed = String(text || '').replace(/^\uFEFF/, '').trimStart();
    if (!trimmed) return { ok: false, reason: 'Empty manifest' };
    const lower = trimmed.slice(0, 512).toLowerCase();
    if (lower.startsWith('<!doctype html') || lower.startsWith('<html') || lower.startsWith('<head') || lower.startsWith('<body')) {
      return { ok: false, reason: 'HTML document instead of manifest' };
    }
    if (lower.startsWith('{')) {
      return { ok: false, reason: 'JSON payload instead of manifest' };
    }
    return { ok: true };
  }

  function parseExpiryFromUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      const oe = u.searchParams.get('oe');
      if (oe && /^[0-9a-fA-F]{8}$/.test(oe)) return parseInt(oe, 16) * 1000;
      for (const p of ['expire', 'exp', 'Expires', 'expires', 'e']) {
        const val = u.searchParams.get(p);
        if (val && /^\d{9,13}$/.test(val)) {
          const n = parseInt(val, 10);
          return n > 1e12 ? n : n * 1000;
        }
      }
    } catch {}
    return null;
  }

  function decodeEfg(rawUrl) {
    try {
      const u = new URL(rawUrl);
      const efg = u.searchParams.get('efg');
      if (!efg) return null;
      const b64 = efg.replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      const json = typeof atob === 'function' ? atob(padded) : Buffer.from(padded, 'base64').toString('utf8');
      return JSON.parse(json);
    } catch {
      return null;
    }
  }

  return {
    parseAttributeList,
    resolveUrl,
    parseByteRange,
    parseHlsMaster,
    parseHlsMedia,
    selectAudioRendition,
    parseMpdDuration,
    parseDashManifest,
    parseExpiryFromUrl,
    decodeEfg,
    hasAudioCodec,
    hasVideoCodec,
    looksLikeHtmlOrChallenge,
    looksLikeMp4,
    looksLikeFmp4Segment,
    looksLikeWebm,
    looksLikeTs,
    looksLikeAdts,
    validateMediaResponse,
    validateManifestText
  };
});
