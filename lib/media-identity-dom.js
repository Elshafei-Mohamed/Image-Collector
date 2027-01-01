// ============================================
// Media Collector — generic DOM signal collector / snapshot builder
// Platform-agnostic: platform adapters supply container selectors and identity extractors.
// ============================================
(function (root, factory) {
  if (typeof module === 'object' && module.exports && typeof window === 'undefined') {
    module.exports = factory();
  } else {
    root.MediaCollectorIdentityDom = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_CONTAINER_SELECTORS = [
    'article',
    '[role="article"]',
    'shreddit-post',
    '[data-testid="tweet"]',
    '[data-urn]',
    '[data-pagelet]',
    'li'
  ];

  const VIDEO_EVENTS = [
    'loadstart', 'loadedmetadata', 'loadeddata', 'playing', 'play', 'pause',
    'seeking', 'durationchange', 'emptied', 'error'
  ];

  function createCollector(options = {}) {
    const win = options.win || (typeof window !== 'undefined' ? window : null);
    const doc = options.doc || (win ? win.document : null);
    const resolver = options.resolver || root.MediaCollectorIdentityResolver || null;
    const getAdapter = typeof options.getAdapter === 'function'
      ? options.getAdapter
      : () => options.adapter || {};
    const states = new WeakMap();
    let tokenSeq = 0;
    let lastPointer = null;

    function nowMs() { return Date.now(); }

    function resolveAbs(rawUrl) {
      if (!rawUrl || typeof rawUrl !== 'string') return '';
      if (/^(?:blob:|data:)/i.test(rawUrl)) return rawUrl;
      try {
        return new URL(rawUrl, win.location.href).href;
      } catch {
        return rawUrl;
      }
    }

    function normalizeKey(rawUrl) {
      if (!rawUrl) return '';
      if (resolver && typeof resolver.normalizeUrl === 'function') return resolver.normalizeUrl(rawUrl).canonical;
      return String(rawUrl).split('#')[0].split('?')[0];
    }

    function redact(rawUrl) {
      if (!rawUrl) return '';
      if (resolver && typeof resolver.redactUrl === 'function') return resolver.redactUrl(rawUrl);
      return String(rawUrl).split('#')[0].split('?')[0];
    }

    function readVideoUrls(video) {
      const urls = [];
      const add = (raw) => {
        const abs = resolveAbs(raw);
        if (!abs) return;
        if (!urls.includes(abs)) urls.push(abs);
      };
      try { if (video.currentSrc) add(video.currentSrc); } catch {}
      try { add(video.getAttribute('src')); } catch {}
      try { add(video.src); } catch {}
      try {
        video.querySelectorAll('source[src]').forEach((s) => add(s.getAttribute('src')));
      } catch {}
      return urls;
    }

    function recordSourceHistory(video, state) {
      const urls = readVideoUrls(video);
      for (const raw of urls) {
        const key = normalizeKey(raw);
        if (!key) continue;
        const last = state.srcHistory[state.srcHistory.length - 1];
        if (last && last.canonical === key) continue;
        state.srcHistory.push({
          at: nowMs(),
          canonical: key,
          redacted: redact(raw)
        });
        if (state.srcHistory.length > 12) state.srcHistory.shift();
      }
    }

    function onVideoEvent(video, eventName) {
      const state = ensureState(video);
      const t = nowMs();
      state.lastActivityAt = t;
      if (eventName === 'playing' || eventName === 'play') {
        state.lastPlayedAt = t;
      }
      if (eventName === 'loadedmetadata' || eventName === 'durationchange') {
        state.loadedAt = t;
      }
      if (eventName === 'loadstart' || eventName === 'emptied') {
        recordSourceHistory(video, state);
        state.srcChangedAt = t;
      }
    }

    function ensureState(video) {
      if (!video || video.tagName !== 'VIDEO') return null;
      let state = states.get(video);
      if (state) return state;
      state = {
        token: `el_${++tokenSeq}_${Math.random().toString(36).slice(2, 6)}`,
        firstSeenAt: nowMs(),
        lastActivityAt: nowMs(),
        lastPlayedAt: null,
        loadedAt: null,
        srcChangedAt: nowMs(),
        srcHistory: [],
        attached: false
      };
      states.set(video, state);
      recordSourceHistory(video, state);
      if (!state.attached) {
        state.attached = true;
        for (const ev of VIDEO_EVENTS) {
          try {
            video.addEventListener(ev, () => onVideoEvent(video, ev), { passive: true });
          } catch {}
        }
      }
      return state;
    }

    function bindVideo(video) {
      if (video && video.tagName === 'VIDEO') ensureState(video);
      return video;
    }

    function noteAttributeChange(video) {
      if (!video || video.tagName !== 'VIDEO') return;
      const state = ensureState(video);
      recordSourceHistory(video, state);
      state.srcChangedAt = nowMs();
      state.lastActivityAt = nowMs();
    }

    function updatePointer(e) {
      if (e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
        lastPointer = { x: e.clientX, y: e.clientY };
      }
    }

    function findVideoAtPoint(e) {
      let video = null;
      if (e && typeof e.composedPath === 'function') {
        try {
          for (const node of e.composedPath()) {
            if (node && node.tagName === 'VIDEO') { video = node; break; }
          }
        } catch {}
      }
      if (!video && e && doc && typeof doc.elementsFromPoint === 'function' && Number.isFinite(e.clientX)) {
        try {
          for (const el of doc.elementsFromPoint(e.clientX, e.clientY)) {
            if (el && el.tagName === 'VIDEO') { video = el; break; }
          }
        } catch {}
      }
      return video;
    }

    function getVideoAtLastPointer() {
      if (!lastPointer) return null;
      return findVideoAtPoint({
        clientX: lastPointer.x,
        clientY: lastPointer.y,
        composedPath: () => []
      });
    }

    function computeVisibility(video) {
      try {
        const rect = video.getBoundingClientRect();
        const vw = win.innerWidth || 1;
        const vh = win.innerHeight || 1;
        const visibleW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
        const visibleH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
        const area = Math.max(1, rect.width * rect.height);
        return {
          visibility: Math.max(0, Math.min(1, (visibleW * visibleH) / area)),
          rect: { width: rect.width, height: rect.height }
        };
      } catch {
        return { visibility: 0, rect: { width: 0, height: 0 } };
      }
    }

    function containerMatchesSelector(node, selectorList) {
      if (!node || !node.matches) return false;
      for (const sel of selectorList) {
        try { if (node.matches(sel)) return true; } catch {}
      }
      return false;
    }

    function findContainer(video, adapter) {
      const selectors = (adapter && Array.isArray(adapter.containerSelectors) && adapter.containerSelectors.length)
        ? adapter.containerSelectors
        : DEFAULT_CONTAINER_SELECTORS;
      // Priority order: semantic post containers first (as provided by the platform adapter)
      for (const sel of selectors) {
        let c = null;
        try { c = video.closest(sel); } catch {}
        if (c && c !== doc.body && c !== doc.documentElement) return c;
      }
      // Fallback: walk up while this ancestor still contains only the selected video
      let p = video.parentElement;
      let candidate = p;
      for (let i = 0; i < 8 && p && p !== doc.body && p !== doc.documentElement; i++) {
        let vids = [];
        try { vids = Array.from(p.querySelectorAll('video')); } catch {}
        if (vids.length > 1) break;
        candidate = p;
        p = p.parentElement;
      }
      return candidate || video.parentElement;
    }

    function makeEvidence(raw, source, node, meta) {
      if (!raw || raw.id == null) return null;
      const id = String(raw.id).trim();
      if (!id) return null;
      return {
        id,
        kind: ['media', 'post', 'unknown'].includes(raw.kind) ? raw.kind : 'unknown',
        source,
        confidence: raw.confidence || 'strong',
        attribute: raw.attribute || null,
        redactedHref: raw.href ? redact(raw.href) : null,
        mediaIndex: meta.mediaIndex,
        mediaCount: meta.mediaCount,
        containerSelector: meta.containerSelector || null,
        nodeTag: node && node.tagName ? node.tagName.toLowerCase() : null,
        distance: meta.distance != null ? meta.distance : null
      };
    }

    function extractIdentityEvidence(video, container, adapter) {
      const evidence = [];
      const seen = new Set();
      const add = (raw, source, node, meta) => {
        const ev = makeEvidence(raw, source, node, meta);
        if (!ev) return;
        const key = `${ev.kind}|${ev.id}|${ev.source}`;
        if (seen.has(key)) return;
        seen.add(key);
        evidence.push(ev);
      };

      let mediaCount = 1;
      let mediaIndex = 0;
      if (container) {
        try {
          const vids = Array.from(container.querySelectorAll('video'));
          mediaCount = Math.max(1, vids.length);
          mediaIndex = Math.max(0, vids.indexOf(video));
        } catch {}
      }
      const metaBase = { mediaIndex, mediaCount, containerSelector: container && container.tagName ? container.tagName.toLowerCase() : null };

      // 1. The selected video element's own identity attributes
      if (adapter && typeof adapter.extractFromAttributes === 'function') {
        try {
          for (const raw of adapter.extractFromAttributes(video, video) || []) add(raw, 'container-attr', video, { ...metaBase, distance: 0 });
        } catch {}
      }

      // 2. Walk from the nearest content container outward, but never cross into a wrapper that adds
      //    more video elements or multiple post containers (prevents pulling a feed-level link).
      if (container) {
        let node = container;
        let distance = 1;
        for (let i = 0; i < 4 && node && node !== doc.body && node !== doc.documentElement; i++) {
          let nodeVideoCount = 1;
          try { nodeVideoCount = node.querySelectorAll('video').length; } catch {}
          if (i > 0 && nodeVideoCount > mediaCount) break;
          // Stop if this ancestor contains multiple post containers other than this container
          try {
            const selectors = (adapter && adapter.containerSelectors) || DEFAULT_CONTAINER_SELECTORS;
            let containerCount = 0;
            for (const sel of selectors.slice(0, 2)) {
              try { containerCount = Math.max(containerCount, node.querySelectorAll(sel).length); } catch {}
            }
            if (i > 0 && containerCount > 1) break;
          } catch {}
          const nodeMeta = { ...metaBase, distance };
          let foundHere = false;
          if (adapter && typeof adapter.extractFromAttributes === 'function') {
            try {
              const attrs = adapter.extractFromAttributes(node, video) || [];
              attrs.forEach((raw) => { add(raw, 'container-attr', node, nodeMeta); if (raw && raw.id != null) foundHere = true; });
            } catch {}
          }
          if (adapter && typeof adapter.extractFromLinks === 'function') {
            try {
              const links = adapter.extractFromLinks(node, video) || [];
              links.forEach((raw) => { add(raw, 'container-link', node, nodeMeta); if (raw && raw.id != null) foundHere = true; });
            } catch {}
          }
          if (foundHere) break;
          node = node.parentElement;
          distance++;
        }
      }

      // 3. Page URL identity (weaker contextual evidence)
      if (adapter && typeof adapter.pageUrlIdentity === 'function') {
        try {
          const pi = adapter.pageUrlIdentity(win.location.href);
          if (pi && pi.id != null) {
            add({
              id: pi.id,
              kind: pi.kind || 'post',
              confidence: 'moderate',
              href: win.location.href
            }, 'page-url', null, { mediaIndex: null, mediaCount: null, containerSelector: null, distance: null });
          }
        } catch {}
      }

      return { evidence, mediaCount, mediaIndex };
    }

    function collectPosterUrls(video, container) {
      const urls = [];
      const add = (raw) => {
        const abs = resolveAbs(raw);
        if (!abs || /^data:image\/svg/i.test(abs)) return;
        if (!urls.includes(abs)) urls.push(abs);
      };
      try { if (video.poster) add(video.poster); } catch {}
      try {
        const posterAttr = video.getAttribute('poster');
        if (posterAttr) add(posterAttr);
      } catch {}
      if (container && container.querySelectorAll) {
        try {
          container.querySelectorAll('img').forEach((img) => {
            if (urls.length >= 8) return;
            add(img.currentSrc || img.src || img.getAttribute('src'));
          });
        } catch {}
      }
      return urls.slice(0, 8);
    }

    function snapshotVideo(video, extra = {}) {
      if (!video || video.tagName !== 'VIDEO') return null;
      const state = ensureState(video);
      const adapter = getAdapter(extra.platform || null) || {};
      let container = null;
      if (adapter && typeof adapter.findContainer === 'function') {
        try { container = adapter.findContainer(video); } catch {}
      }
      if (!container) container = findContainer(video, adapter);
      const { evidence, mediaCount, mediaIndex } = extractIdentityEvidence(video, container, adapter);
      const vis = computeVisibility(video);
      const allVideos = doc ? Array.from(doc.querySelectorAll('video')) : [];
      const videoCountOnPage = allVideos.length;
      const videoIndexOnPage = allVideos.indexOf(video);
      const urls = readVideoUrls(video);
      let posterAbs = '';
      try { posterAbs = resolveAbs(video.poster || video.getAttribute('poster') || ''); } catch {}
      if (!posterAbs) {
        try {
          const img = video.parentElement && video.parentElement.querySelector && video.parentElement.querySelector('img');
          if (img) posterAbs = resolveAbs(img.currentSrc || img.src || img.getAttribute('src') || '');
        } catch {}
      }

      const durationNum = Number(video.duration);
      const vw = Number(video.videoWidth) || 0;
      const vh = Number(video.videoHeight) || 0;
      const readyState = Number(video.readyState);
      const paused = Boolean(video.paused);
      const ended = Boolean(video.ended);

      const identityEvidence = evidence;
      const snapshot = {
        platform: extra.platform || null,
        pageUrl: win.location.href,
        frameId: 0,
        capturedAt: nowMs(),
        element: {
          token: state.token,
          isConnected: Boolean(video.isConnected),
          tagName: 'VIDEO',
          videoWidth: vw,
          videoHeight: vh,
          duration: Number.isFinite(durationNum) && durationNum > 0 ? durationNum : null,
          currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : 0,
          paused,
          ended,
          muted: Boolean(video.muted || video.volume === 0),
          readyState: Number.isFinite(readyState) ? readyState : null,
          playing: !paused && !ended && Number.isFinite(readyState) && readyState >= 2,
          visibility: vis.visibility,
          rect: vis.rect,
          currentSrc: resolveAbs(video.currentSrc || ''),
          src: resolveAbs(video.getAttribute('src') || ''),
          sources: urls,
          poster: posterAbs,
          videoCountOnPage,
          videoIndexOnPage: videoIndexOnPage >= 0 ? videoIndexOnPage : null,
          firstSeenAt: state.firstSeenAt,
          lastActivityAt: state.lastActivityAt,
          lastPlayedAt: state.lastPlayedAt,
          loadedAt: state.loadedAt,
          srcChangedAt: state.srcChangedAt,
          srcHistory: state.srcHistory.slice(-10)
        },
        container: {
          selector: container && container.tagName ? container.tagName.toLowerCase() : null,
          mediaIndex,
          mediaCount,
          posterUrls: collectPosterUrls(video, container),
          identityEvidence,
          identityContainerTag: container && container.tagName ? container.tagName.toLowerCase() : null
        },
        identityEvidence,
        pageContext: {
          url: win.location.href,
          videoCount: videoCountOnPage,
          frameId: 0
        }
      };
      return snapshot;
    }

    function getElementState(video) {
      return video ? states.get(video) || null : null;
    }

    return {
      bindVideo,
      noteAttributeChange,
      snapshotVideo,
      getElementState,
      updatePointer,
      findVideoAtPoint,
      getVideoAtLastPointer,
      getLastPointer: () => lastPointer,
      resolveAbsoluteUrl: resolveAbs
    };
  }

  return { createCollector, DEFAULT_CONTAINER_SELECTORS };
});
