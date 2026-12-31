let dropContainer = null;
let isDragging = false;
let draggedImageUrl = null;
let draggedImageVariants = null;

const IdentityResolver = window.MediaCollectorIdentityResolver || null;
const DomIdentity = window.MediaCollectorIdentityDom || null;
let identityCollector = null;
let identityStatusEl = null;
let identityStatusTimer = null;

// ============================================
// ENGINE: استخراج أعلى جودة متاحة للصورة
// ============================================

// Resolve relative URLs to absolute
function resolveUrl(url) {
  if (!url || typeof url !== "string") return null;
  
  // Skip data: and blob: URLs
  if (url.startsWith("data:") || url.startsWith("blob:")) return url;
  
  // Skip data: placeholders like "data:," or "data:image/svg..."
  if (url.startsWith("data:")) return null;
  
  try {
    // Resolve relative URLs against page location
    const resolved = new URL(url, location.href).href;
    return resolved;
  } catch {
    return null;
  }
}

function findImageUrl(element) {
  if (!element) return null;

  // 1. لو العنصر نفسه IMG
  if (element.tagName === "IMG") {
    const result = extractAllVariants(element);
    return result.variants.length > 0 ? result.variants[0].url : null;
  }

  // 2. لو في IMG جوّاه
  const imgInside = element.querySelector("img");
  if (imgInside) {
    const result = extractAllVariants(imgInside);
    return result.variants.length > 0 ? result.variants[0].url : null;
  }

  // 3. لو هو نفسه جوه IMG
  const parentImg = element.closest("img");
  if (parentImg) {
    const result = extractAllVariants(parentImg);
    return result.variants.length > 0 ? result.variants[0].url : null;
  }

  return null;
}

// FEATURE 2: Extract ALL quality variants with labels
function extractAllVariants(img) {
  const candidates = [];

  // ---- أولاً: data attributes (الأعلى أولوية لأنها غالباً الأصلية) ----
  const dataAttrs = [
    { attr: "data-src", label: "Original" },
    { attr: "data-original", label: "Original" },
    { attr: "data-full", label: "Full" },
    { attr: "data-full-src", label: "Full" },
    { attr: "data-large", label: "Large" },
    { attr: "data-large-file", label: "Large" },
    { attr: "data-orig-file", label: "Original" },
    { attr: "data-hi-res", label: "High-Res" },
    { attr: "data-zoom-src", label: "Zoom" },
    { attr: "data-lazy-src", label: "Source" },
    { attr: "data-url", label: "Source" },
    { attr: "data-image", label: "Source" },
    { attr: "data-raw-src", label: "Raw" },
  ];

  for (const { attr, label } of dataAttrs) {
    const val = img.getAttribute(attr);
    if (val && isValidImageUrl(val)) {
      const resolved = resolveUrl(val);
      if (resolved) {
        const widthFromUrl = extractWidthFromUrl(resolved);
        const finalLabel = widthFromUrl || label;
        candidates.push({ url: resolved, label: finalLabel, score: 100 });
      }
    }
  }

  // ---- ثانياً: srcset (get ALL entries with descriptors) ----
  const srcset = img.getAttribute("srcset") || img.getAttribute("data-srcset");
  if (srcset) {
    const allFromSrcset = parseSrcsetAll(srcset);
    allFromSrcset.forEach(item => {
      const resolved = resolveUrl(item.url);
      if (resolved) {
        const widthScore = item.width ? Math.min(item.width / 100, 99) : 0;
        candidates.push({ url: resolved, label: item.label, score: 90 + widthScore });
      }
    });
  }

  // ---- ثالثاً: picture > source[srcset] ----
  const picture = img.closest("picture");
  if (picture) {
    const sources = picture.querySelectorAll("source");
    for (const source of sources) {
      const ss = source.getAttribute("srcset");
      if (ss) {
        const allFromSource = parseSrcsetAll(ss);
        allFromSource.forEach(item => {
          const resolved = resolveUrl(item.url);
          if (resolved) {
            const widthScore = item.width ? Math.min(item.width / 100, 99) : 0;
            candidates.push({ url: resolved, label: item.label, score: 85 + widthScore });
          }
        });
      }
    }
  }

  // ---- رابعاً: currentSrc (ما اختاره المتصفح فعلياً) ----
  if (img.currentSrc && isValidImageUrl(img.currentSrc)) {
    const resolved = resolveUrl(img.currentSrc);
    if (resolved) {
      const widthFromUrl = extractWidthFromUrl(resolved);
      const label = widthFromUrl || "Current";
      candidates.push({ url: resolved, label, score: 60 });
    }
  }

  // ---- خامساً: src العادي (الأقل أولوية) ----
  if (img.src && isValidImageUrl(img.src)) {
    const resolved = resolveUrl(img.src);
    if (resolved) {
      const widthFromUrl = extractWidthFromUrl(resolved);
      const label = widthFromUrl || "Source";
      candidates.push({ url: resolved, label, score: 40 });
    }
  }

  // Dedup by exact resolved URL (before any cleaning), keep highest score
  const urlMap = new Map();
  candidates.forEach(c => {
    if (!urlMap.has(c.url) || urlMap.get(c.url).score < c.score) {
      urlMap.set(c.url, c);
    }
  });

  // Add cleanUrl version once as "Original" if it differs from all existing URLs
  const sortedRaw = Array.from(urlMap.values()).sort((a, b) => b.score - a.score);
  if (sortedRaw.length > 0) {
    const cleaned = cleanUrl(sortedRaw[0].url);
    if (cleaned && !urlMap.has(cleaned)) {
      urlMap.set(cleaned, { url: cleaned, label: "Original", score: sortedRaw[0].score + 10 });
    }
  }

  // Sort by score (highest / Original first)
  const variants = Array.from(urlMap.values())
    .sort((a, b) => b.score - a.score)
    .map(c => ({ url: c.url, label: c.label }));

  return { variants };
}

// Extract width from URL parameters or path
function extractWidthFromUrl(url) {
  try {
    const parsed = new URL(url);
    
    // Check common width params
    const widthParams = ['w', 'width', 'maxwidth'];
    for (const p of widthParams) {
      const val = parsed.searchParams.get(p);
      if (val && /^\d+$/.test(val)) {
        return `${val}w`;
      }
    }
    
    // Check path patterns like /800x600/ or -800x600
    const pathMatch = parsed.pathname.match(/[/-](\d{3,})x\d+/);
    if (pathMatch) {
      return `${pathMatch[1]}w`;
    }
  } catch {}
  
  return null;
}

// Parse srcset and return ALL entries with labels
function parseSrcsetAll(srcset) {
  if (!srcset) return [];

  try {
    const entries = srcset
      .split(",")
      .map((entry) => {
        const parts = entry.trim().split(/\s+/);
        const url = parts[0];
        const desc = parts[1] || "";

        if (!url || !isValidImageUrl(url)) return null;

        let label = "Source";
        let width = 0;

        if (desc.endsWith("w")) {
          width = parseInt(desc) || 0;
          label = desc;
        } else if (desc.endsWith("x")) {
          const density = parseFloat(desc) || 1;
          label = `${density}x`;
          width = density * 1000; // for sorting
        }

        return { url, label, width };
      })
      .filter(e => e !== null);

    // Sort by width descending
    entries.sort((a, b) => b.width - a.width);
    
    return entries;
  } catch {
    return [];
  }
}

// تنظيف الـ URL من البارامترات اللي بتغير الحجم
function cleanUrl(url) {
  if (!url || url.startsWith("data:")) return url;

  try {
    // شيل بارامترات تغيير الحجم الشهيرة
    const resizeParams = [
      "w",
      "h",
      "width",
      "height",
      "resize",
      "fit",
      "crop",
      "auto",
      "fm",
      "q",
      "quality",
      "format",
      "compress",
      "size",
      "thumbnail",
      "thumb",
      "small",
      "dpr",
      "scale",
      "maxwidth",
      "maxheight",
    ];

    const parsed = new URL(url);

    // لو المسار بيحتوي على أبعاد زي /800x600/ أو /w800/ حاول تشيلها
    // (مثلاً Cloudinary, WordPress, Shopify)
    let path = parsed.pathname;

    // Cloudinary pattern: /upload/w_800,h_600/ → /upload/
    path = path.replace(/\/(?:w_\d+|h_\d+|c_\w+|q_\w+|f_\w+|,)+\//g, "/");

    // WordPress pattern: image-800x600.jpg → image.jpg
    path = path.replace(/-\d+x\d+(\.\w+)$/, "$1");

    parsed.pathname = path;

    resizeParams.forEach((p) => parsed.searchParams.delete(p));

    return parsed.toString();
  } catch {
    return url;
  }
}

function isValidImageUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("data:image/")) return true;
  if (url.startsWith("blob:")) return true;
  return (
    /\.(jpg|jpeg|png|webp|gif|svg|avif|bmp|tiff)(\?.*)?$/i.test(url) ||
    url.startsWith("http")
  );
}

// ============================================
// DROP CONTAINER
// ============================================
function createDropContainer() {
  if (document.getElementById("img-collector-container")) {
    dropContainer = document.getElementById("img-collector-container");
    return;
  }

  dropContainer = document.createElement("div");
  dropContainer.id = "img-collector-container";
  dropContainer.innerHTML = `
    <div class="collector-pulse-ring"></div>
    <div class="collector-thumbnail-preview"></div>
    <div class="img-collector-hud">
      <div class="hud-corners top-left"></div>
      <div class="hud-corners top-right"></div>
      <div class="hud-corners bottom-left"></div>
      <div class="hud-corners bottom-right"></div>

      <div class="hud-glyph">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" stroke-width="1.75"
          stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
          <polyline points="7 10 12 15 17 10"/>
          <line x1="12" y1="15" x2="12" y2="3"/>
        </svg>
      </div>

      <div class="hud-meta">
        <span class="hud-title">DROP TO CAPTURE</span>
        <span class="hud-sub">MAX QUALITY ENGINE</span>
      </div>
    </div>
  `;

  document.body.appendChild(dropContainer);

  dropContainer.addEventListener("dragenter", (e) => e.preventDefault());

  dropContainer.addEventListener("dragover", (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    dropContainer.classList.add("drag-active");
  });

  dropContainer.addEventListener("dragleave", (e) => {
    if (!dropContainer.contains(e.relatedTarget)) {
      dropContainer.classList.remove("drag-active");
    }
  });

  dropContainer.addEventListener("drop", (e) => {
    e.preventDefault();
    dropContainer.classList.remove("drag-active");

    const imageUrl =
      draggedImageUrl ||
      e.dataTransfer.getData("text/uri-list") ||
      e.dataTransfer.getData("text/plain");

    if (imageUrl) {
      // FEATURE 2: Send variants with addImage
      chrome.runtime.sendMessage({
        action: "addImage",
        url: imageUrl,
        variants: draggedImageVariants || [{ url: imageUrl, label: "Source" }],
        source: window.location.hostname,
      });

      dropContainer.classList.add("capture-success");
      setTimeout(() => {
        dropContainer.classList.remove("capture-success");
        hideDropContainer();
      }, 480);
    } else {
      hideDropContainer();
    }
  });
}

function showDropContainer() {
  createDropContainer();
  dropContainer.classList.add("visible");
  
  // Feature 5: Show thumbnail preview
  if (draggedImageUrl) {
    const thumbnailEl = dropContainer.querySelector(".collector-thumbnail-preview");
    if (thumbnailEl) {
      thumbnailEl.style.backgroundImage = `url(${draggedImageUrl})`;
    }
  }
}

function hideDropContainer() {
  if (dropContainer) {
    dropContainer.classList.remove("visible");
    dropContainer.classList.remove("drag-active");
    
    // Feature 5: Clear thumbnail
    const thumbnailEl = dropContainer.querySelector(".collector-thumbnail-preview");
    if (thumbnailEl) {
      thumbnailEl.style.backgroundImage = "";
    }
  }
}

document.addEventListener(
  "dragstart",
  (e) => {
    const targetEl = e.target;
    if (targetEl.tagName === "IMG") {
      const result = extractAllVariants(targetEl);
      if (result.variants.length > 0) {
        isDragging = true;
        draggedImageUrl = result.variants[0].url;
        draggedImageVariants = result.variants;
        showDropContainer();
      }
    }
  },
  true,
);

document.addEventListener(
  "dragend",
  () => {
    isDragging = false;
    draggedImageUrl = null;
    draggedImageVariants = null;
    setTimeout(hideDropContainer, 200);
  },
  true,
);

// Feature 2: Context menu handler
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "findAndCollectImage") {
    const srcUrl = message.srcUrl;
    
    // Resolve srcUrl for comparison
    const resolvedSrcUrl = resolveUrl(srcUrl) || srcUrl;
    
    // Find the matching img element
    const imgs = Array.from(document.querySelectorAll("img"));
    let targetImg = imgs.find(img => {
      // Compare resolved URLs
      const resolvedSrc = resolveUrl(img.src);
      const resolvedCurrentSrc = resolveUrl(img.currentSrc);
      const resolvedDataSrc = resolveUrl(img.getAttribute("data-src"));
      const resolvedDataOriginal = resolveUrl(img.getAttribute("data-original"));
      
      return resolvedSrc === resolvedSrcUrl || 
             resolvedCurrentSrc === resolvedSrcUrl ||
             resolvedDataSrc === resolvedSrcUrl ||
             resolvedDataOriginal === resolvedSrcUrl;
    });

    let finalUrl = null;
    let variants = null;

    if (targetImg) {
      // Run Max Quality Engine
      const result = extractAllVariants(targetImg);
      variants = result.variants;
      finalUrl = variants.length > 0 ? variants[0].url : null;
    }

    // Fall back to resolved srcUrl if no match found
    if (!finalUrl) {
      finalUrl = resolvedSrcUrl;
      variants = [{ url: resolvedSrcUrl, label: "Source" }];
    }

    // Send to background
    chrome.runtime.sendMessage({
      action: "addImage",
      url: finalUrl,
      variants: variants,
      source: window.location.hostname
    });

    sendResponse({ success: true });
    return true;
  }

  if (message.action === "getOnScreenVideoFingerprint") {
    const videos = Array.from(document.querySelectorAll("video"));
    let best = null;
    let bestScore = -1;
    for (const v of videos) {
      const fp = buildVideoFingerprint(v);
      const s = (fp.playing ? 100 : 0) + (fp.visibility * 50) + (fp.videoWidth > 0 ? 10 : 0);
      if (s > bestScore && fp.visibility > 0.1) {
        bestScore = s;
        best = fp;
      }
    }
    sendResponse({ fingerprint: best });
    return true;
  }

  if (message.action === "findAndCollectVideo") {
    const rawSrc = message.srcUrl || "";
    const resolvedSrc = resolveUrl(rawSrc);
    const videos = Array.from(document.querySelectorAll("video"));

    let targetVideo = videos.find((v) => {
      if (resolvedSrc && resolveUrl(v.currentSrc) === resolvedSrc) return true;
      if (resolvedSrc && resolveUrl(v.getAttribute("src")) === resolvedSrc) return true;
      return Array.from(v.querySelectorAll("source")).some(
        (s) => resolvedSrc && resolveUrl(s.getAttribute("src")) === resolvedSrc
      );
    });

    if (targetVideo) {
      resolveAndCollectVideo(targetVideo).then((result) => {
        sendResponse({
          success: Boolean(result && result.success),
          reason: result && result.reason || null,
          status: result && result.status || null,
          conflict: Boolean(result && result.conflict)
        });
      }).catch((err) => {
        sendResponse({ success: false, reason: String(err && err.message ? err.message : err) });
      });
      return true;
    }

    if (resolvedSrc && isDirectVideoUrl(resolvedSrc)) {
      sendVideoToBackground({
        url: resolvedSrc,
        variants: [{ url: resolvedSrc, label: getVideoExtLabel(resolvedSrc) }],
        poster: null,
        duration: null,
        width: null,
        height: null,
        source: window.location.hostname
      });
      sendResponse({ success: true });
      return true;
    }

    sendResponse({ success: false });
    return true;
  }

  if (message.action === "resolvePostMedia") {
    (async () => {
      try {
        const item = message.item || {};
        const platform = item.platform || detectPlatformFromHost(location.hostname) || undefined;
        const identityId = item.identityId || item.assetId || item.matchedId || null;
        const pinnedIdentity = {
          platform: item.platform || platform || null,
          identityId: item.identityId || null,
          postId: item.postId || null,
          mediaId: item.mediaId || null,
          assetId: item.assetId || null,
          canonicalMediaKey: item.canonicalMediaKey || item.identityKey || null,
          url: item.url || item.videoUrl || null,
          duration: item.duration || null,
          width: item.width || null,
          height: item.height || null,
          variants: item.variants || null,
          pageUrl: item.pageUrl || null
        };
        const reply = await lookupPageExtractor({
          platform,
          id: identityId,
          identitySource: item.identitySource || "url",
          url: item.pageUrl || location.href,
          fingerprint: message.fingerprint || null,
          refresh: true,
          pinnedIdentity,
          record: {
            identityId,
            permalink: item.permalink || null,
            platform: item.platform || platform || null
          }
        }, 15000);
        if (reply && reply.item && reply.item.url) {
          sendResponse({
            success: true,
            item: reply.item,
            identitySource: reply.identitySource,
            matchedId: reply.matchedId,
            ambiguous: Boolean(reply.ambiguous)
          });
        } else {
          sendResponse({
            success: false,
            conflict: Boolean(reply && reply.conflict),
            reason: (reply && reply.reason) || "extractor could not re-resolve media"
          });
        }
      } catch (err) {
        sendResponse({ success: false, reason: String(err && err.message ? err.message : err) });
      }
    })();
    return true;
  }

  if (message.action === "pageFetchResource") {
    (async () => {
      try {
        const res = await pageFetchInPage(message.url, { headers: message.headers || {} }, message.timeoutMs || 120000);
        sendResponse(res);
      } catch (err) {
        sendResponse({ ok: false, error: String(err && err.message ? err.message : err), via: "page" });
      }
    })();
    return true;
  }
});

// ============================================
// PHASE 1 VIDEO: Direct mp4/webm/mov Detection
// ============================================
let videoOverlayBtn = null;
let activeVideoEl = null;
let videoHideTimer = null;
let videoResetTimer = null;

const VIDEO_BTN_DEFAULT_HTML = `
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
    <polyline points="7 10 12 15 17 10"/>
    <line x1="12" y1="15" x2="12" y2="3"/>
  </svg>
  <span>Collect</span>
`;

const VIDEO_BTN_SUCCESS_HTML = `
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
    <polyline points="20 6 9 17 4 12"/>
  </svg>
  <span>Saved</span>
`;

// ============================================
// GENERIC IDENTITY / PAGE-BRIDGE HELPERS
// ============================================
function detectPlatformFromHost(hostname) {
  const h = String(hostname || location.hostname || '').toLowerCase();
  const is = (d) => h === d || h.endsWith('.' + d);
  if (is('instagram.com')) return 'instagram';
  if (is('facebook.com')) return 'facebook';
  if (is('threads.net') || is('threads.com')) return 'threads';
  if (is('tiktok.com')) return 'tiktok';
  if (is('x.com') || is('twitter.com')) return 'x';
  if (is('reddit.com')) return 'reddit';
  if (is('pinterest.com') || is('pin.it')) return 'pinterest';
  if (is('linkedin.com')) return 'linkedin';
  return null;
}

// ---- Platform-specific DOM identity adapters (context/scoping only; core resolver is platform-agnostic) ----
function domAttrEvidence(el, rules) {
  const out = [];
  if (!el || !el.getAttribute) return out;
  for (const rule of rules || []) {
    const val = el.getAttribute(rule.attr);
    if (!val) continue;
    const m = String(val).match(rule.regex);
    if (m && m[1]) {
      out.push({ id: m[1], kind: rule.kind, attribute: rule.attr, confidence: 'strong' });
    }
  }
  return out;
}

function domLinkEvidence(container, patterns) {
  const out = [];
  const seen = new Set();
  if (!container || !container.querySelectorAll) return out;
  const links = container.tagName === 'A' ? [container] : Array.from(container.querySelectorAll('a[href]'));
  for (const a of links) {
    const href = a.getAttribute('href') || '';
    if (!href || href.startsWith('javascript:')) continue;
    for (const p of patterns) {
      const m = href.match(p.regex);
      if (m && m[1]) {
        const key = `${p.kind}|${m[1]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ id: m[1], kind: p.kind, href, linkKind: p.kind, confidence: 'strong' });
      }
    }
  }
  return out;
}

const PLATFORM_DOM_ADAPTERS = {
  instagram: {
    containerSelectors: ['article', '[role="article"]', 'li', '[data-pagelet]'],
    extractFromAttributes(el) {
      return domAttrEvidence(el, [
        { attr: 'data-video-id', kind: 'media', regex: /^([A-Za-z0-9_-]{4,})$/ },
        { attr: 'data-post-id', kind: 'post', regex: /^([A-Za-z0-9_-]{4,})$/ },
        { attr: 'post-id', kind: 'post', regex: /^([A-Za-z0-9_-]{4,})$/ }
      ]);
    },
    extractFromLinks(container) {
      return domLinkEvidence(container, [
        { regex: /\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/, kind: 'post' }
      ]);
    },
    pageUrlIdentity(href) {
      const m = String(href || '').match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);
      return m ? { id: m[1], kind: 'post' } : null;
    }
  },
  facebook: {
    containerSelectors: ['article', '[role="article"]', '[data-pagelet]', 'li'],
    extractFromAttributes(el) {
      return domAttrEvidence(el, [
        { attr: 'data-video-id', kind: 'media', regex: /^(\d{5,})$/ },
        { attr: 'data-post-id', kind: 'post', regex: /^(\d{5,})$/ },
        { attr: 'post-id', kind: 'post', regex: /^(\d{5,})$/ },
        { attr: 'story_id', kind: 'post', regex: /^(\d{5,})$/ },
        { attr: 'data-id', kind: 'post', regex: /^(\d{5,})$/ }
      ]);
    },
    extractFromLinks(container) {
      return domLinkEvidence(container, [
        { regex: /\/(?:reel|videos)\/(\d+)/, kind: 'media' },
        { regex: /[?&]v=(\d+)/, kind: 'media' },
        { regex: /\/(?:posts|permalink)\/(\d+)/, kind: 'post' },
        { regex: /\/groups\/[^/]+\/(?:posts|permalink)\/(\d+)/, kind: 'post' },
        { regex: /[?&]story_fbid=(\d+)/, kind: 'post' }
      ]);
    },
    pageUrlIdentity(href) {
      const s = String(href || '');
      let m = s.match(/\/(?:reel|videos)\/(\d+)/) || s.match(/[?&]v=(\d+)/);
      if (m) return { id: m[1], kind: 'media' };
      m = s.match(/\/(?:posts|permalink)\/(\d+)/) ||
        s.match(/\/groups\/[^/]+\/(?:posts|permalink)\/(\d+)/) ||
        s.match(/[?&]story_fbid=(\d+)/);
      return m ? { id: m[1], kind: 'post' } : null;
    }
  },
  threads: {
    containerSelectors: ['article', '[role="article"]', 'li', '[data-pagelet]'],
    extractFromAttributes(el) {
      return domAttrEvidence(el, [
        { attr: 'data-video-id', kind: 'media', regex: /^([A-Za-z0-9_-]{4,})$/ },
        { attr: 'data-post-id', kind: 'post', regex: /^([A-Za-z0-9_-]{4,})$/ },
        { attr: 'post-id', kind: 'post', regex: /^([A-Za-z0-9_-]{4,})$/ }
      ]);
    },
    extractFromLinks(container) {
      return domLinkEvidence(container, [
        { regex: /\/(?:post|t)\/([A-Za-z0-9_-]+)/, kind: 'post' }
      ]);
    },
    pageUrlIdentity(href) {
      const m = String(href || '').match(/\/(?:post|t)\/([A-Za-z0-9_-]+)/);
      return m ? { id: m[1], kind: 'post' } : null;
    }
  },
  tiktok: {
    containerSelectors: ['article', '[data-e2e="recommend-list-item-container"]', '[data-e2e="user-post-item"]', '[data-e2e="browse-video"]', 'li'],
    extractFromAttributes(el) {
      return domAttrEvidence(el, [
        { attr: 'data-video-id', kind: 'media', regex: /^(\d{6,})$/ },
        { attr: 'data-item-id', kind: 'media', regex: /^(\d{6,})$/ }
      ]);
    },
    extractFromLinks(container) {
      return domLinkEvidence(container, [
        { regex: /\/video\/(\d+)/, kind: 'media' }
      ]);
    },
    pageUrlIdentity(href) {
      const s = String(href || '');
      let m = s.match(/\/video\/(\d+)/);
      if (m) return { id: m[1], kind: 'media' };
      m = s.match(/[?&](?:item_id|video_id)=(\d+)/);
      return m ? { id: m[1], kind: 'media' } : null;
    }
  },
  x: {
    containerSelectors: ['article', '[data-testid="tweet"]', '[role="article"]'],
    extractFromAttributes(el) {
      return domAttrEvidence(el, [
        { attr: 'data-video-id', kind: 'media', regex: /^(\d{6,})$/ }
      ]);
    },
    extractFromLinks(container) {
      return domLinkEvidence(container, [
        { regex: /\/status\/(\d+)/, kind: 'post' }
      ]);
    },
    pageUrlIdentity(href) {
      const m = String(href || '').match(/\/status\/(\d+)/);
      return m ? { id: m[1], kind: 'post' } : null;
    }
  },
  reddit: {
    containerSelectors: ['shreddit-post', 'article', '[data-testid="post-container"]', '[data-fullname]', '[data-thing-id]'],
    extractFromAttributes(el) {
      return domAttrEvidence(el, [
        { attr: 'post-id', kind: 'post', regex: /^(?:t3_)?([a-z0-9]{4,})$/i },
        { attr: 'data-post-id', kind: 'post', regex: /^(?:t3_)?([a-z0-9]{4,})$/i },
        { attr: 'data-thing-id', kind: 'post', regex: /^(?:t3_)?([a-z0-9]{4,})$/i },
        { attr: 'data-fullname', kind: 'post', regex: /^(?:t3_)?([a-z0-9]{4,})$/i }
      ]);
    },
    extractFromLinks(container) {
      return domLinkEvidence(container, [
        { regex: /\/comments\/([a-z0-9]+)/i, kind: 'post' }
      ]);
    },
    pageUrlIdentity(href) {
      const m = String(href || '').match(/\/comments\/([a-z0-9]+)/i);
      return m ? { id: m[1], kind: 'post' } : null;
    }
  },
  pinterest: {
    containerSelectors: ['article', '[data-test-id="pin"]', '[data-testid="pin"]', 'li'],
    extractFromAttributes(el) {
      return domAttrEvidence(el, [
        { attr: 'data-pin-id', kind: 'post', regex: /^(\d{4,})$/ }
      ]);
    },
    extractFromLinks(container) {
      return domLinkEvidence(container, [
        { regex: /\/pin\/(\d+)/, kind: 'post' }
      ]);
    },
    pageUrlIdentity(href) {
      const m = String(href || '').match(/\/pin\/(\d+)/);
      return m ? { id: m[1], kind: 'post' } : null;
    }
  },
  linkedin: {
    containerSelectors: ['[data-urn]', '[data-id]', 'article', 'li'],
    extractFromAttributes(el) {
      return domAttrEvidence(el, [
        { attr: 'data-urn', kind: 'post', regex: /(?:urn:li:(?:activity|ugcPost|share|article):)?(\d{6,})/i },
        { attr: 'data-id', kind: 'post', regex: /(?:urn:li:(?:activity|ugcPost|share|article):)?(\d{6,})/i },
        { attr: 'data-video-id', kind: 'media', regex: /^(\d{6,})$/ }
      ]);
    },
    extractFromLinks(container) {
      return domLinkEvidence(container, [
        { regex: /(?:activity|ugcPost)[:-](\d+)/i, kind: 'post' },
        { regex: /\/feed\/update\/urn:li:(?:activity|ugcPost):(\d+)/i, kind: 'post' }
      ]);
    },
    pageUrlIdentity(href) {
      const s = String(href || '');
      const m = s.match(/(?:activity|ugcPost)[:-](\d+)/i) || s.match(/-(\d{8,})(?:-|$)/);
      return m ? { id: m[1], kind: 'post' } : null;
    }
  },
  generic: {
    containerSelectors: ['article', '[role="article"]', 'li', '[data-video-id]'],
    extractFromAttributes(el) {
      return domAttrEvidence(el, [
        { attr: 'data-video-id', kind: 'media', regex: /^([A-Za-z0-9_-]{4,})$/ },
        { attr: 'post-id', kind: 'post', regex: /^([A-Za-z0-9_-]{4,})$/ },
        { attr: 'data-post-id', kind: 'post', regex: /^([A-Za-z0-9_-]{4,})$/ }
      ]);
    },
    extractFromLinks() { return []; },
    pageUrlIdentity() { return null; }
  }
};

function getDomPlatformAdapter(platform) {
  return PLATFORM_DOM_ADAPTERS[platform] || PLATFORM_DOM_ADAPTERS.generic;
}

function mapIdentitySourceToLegacy(ev) {
  if (!ev) return null;
  if (ev.source === 'container-attr' || ev.source === 'container-link') return 'dom-permalink';
  if (ev.source === 'page-url') return 'url';
  return 'url';
}

function getIdentityCollector() {
  if (identityCollector) return identityCollector;
  if (!DomIdentity || !IdentityResolver) return null;
  identityCollector = DomIdentity.createCollector({
    win: window,
    doc: document,
    resolver: IdentityResolver,
    getAdapter: (platform) => getDomPlatformAdapter(platform || detectPlatformFromHost(location.hostname))
  });
  return identityCollector;
}

function pickPrimaryIdentityEvidence(snapshot) {
  const evidence = snapshot && Array.isArray(snapshot.identityEvidence) ? snapshot.identityEvidence : [];
  if (!evidence.length) return null;
  const score = (ev) => {
    let s = 0;
    if (ev.kind === 'media') s += 30;
    if (ev.kind === 'post') s += 15;
    if (ev.source === 'container-attr') s += 25;
    if (ev.source === 'container-link') s += 20;
    if (ev.source === 'page-url') s += 5;
    if (ev.confidence === 'strong') s += 10;
    return s;
  };
  return [...evidence].sort((a, b) => score(b) - score(a))[0] || null;
}

function showIdentityStatus(message, isError = false) {
  try {
    if (!identityStatusEl) {
      identityStatusEl = document.createElement('div');
      identityStatusEl.id = 'mc-identity-status';
      document.body.appendChild(identityStatusEl);
    }
    identityStatusEl.textContent = message;
    identityStatusEl.className = 'visible' + (isError ? ' error' : '');
    clearTimeout(identityStatusTimer);
    identityStatusTimer = setTimeout(() => {
      if (identityStatusEl) identityStatusEl.className = '';
    }, 5200);
  } catch {}
}

function requestNetworkCandidates(timeoutMs = 3000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ candidates: [], timeout: true }), timeoutMs);
    try {
      chrome.runtime.sendMessage({ action: 'getMediaCandidates' }, (res) => {
        if (chrome.runtime.lastError || !res || !Array.isArray(res.candidates)) {
          finish({ candidates: [], reason: chrome.runtime.lastError ? chrome.runtime.lastError.message : 'no response' });
        } else {
          finish(res);
        }
      });
    } catch (err) {
      finish({ candidates: [], reason: String(err && err.message ? err.message : err) });
    }
  });
}

function buildExtractorDomContext(snapshot) {
  return {
    elementToken: snapshot.element.token,
    duration: snapshot.element.duration,
    width: snapshot.element.videoWidth,
    height: snapshot.element.videoHeight,
    poster: snapshot.element.poster,
    currentTime: snapshot.element.currentTime,
    paused: snapshot.element.paused,
    playing: snapshot.element.playing,
    visibility: snapshot.element.visibility,
    currentSrc: snapshot.element.currentSrc,
    sources: snapshot.element.sources,
    videoCountOnPage: snapshot.pageContext.videoCount,
    videoIndexOnPage: snapshot.element.videoIndexOnPage,
    container: {
      mediaIndex: snapshot.container.mediaIndex,
      mediaCount: snapshot.container.mediaCount,
      posterUrls: snapshot.container.posterUrls,
      selector: snapshot.container.selector
    },
    identityEvidence: snapshot.identityEvidence.map((ev) => ({
      id: ev.id,
      kind: ev.kind,
      source: ev.source,
      confidence: ev.confidence,
      mediaIndex: ev.mediaIndex,
      mediaCount: ev.mediaCount
    }))
  };
}

function normalizeExtractorCandidates(reply, platform) {
  if (!reply) return [];
  const out = [];
  const seen = new Set();
  const push = (raw, identitySourceFallback) => {
    if (!raw || !raw.url) return;
    if (!raw.candidateSource) raw = { ...raw, candidateSource: 'extractor' };
    if (!raw.platform) raw = { ...raw, platform };
    if (!raw.identitySource && identitySourceFallback) raw = { ...raw, identitySource: identitySourceFallback };
    const key = `${raw.url}|${raw.mediaId || ''}|${raw.assetId || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(raw);
  };
  if (Array.isArray(reply.candidates)) {
    for (const c of reply.candidates) push(c, reply.identitySource);
  }
  if (reply.item && reply.item.url) push(reply.item, reply.identitySource);
  return out;
}

async function resolveAndCollectVideo(video) {
  const resolver = IdentityResolver;
  const collector = getIdentityCollector();
  if (!resolver || !collector) {
    return { success: false, status: 'unresolved', reason: 'Identity resolver module not loaded' };
  }
  if (!video || video.tagName !== 'VIDEO') {
    return { success: false, status: 'unresolved', reason: 'No video element selected' };
  }
  const platform = detectPlatformFromHost(location.hostname);
  const snapshot = collector.snapshotVideo(video, { platform });
  if (!snapshot) return { success: false, status: 'unresolved', reason: 'Could not snapshot selected video element' };

  const directData = extractVideoData(video);
  const fingerprint = buildVideoFingerprint(video);
  const primaryEvidence = pickPrimaryIdentityEvidence(snapshot);
  const legacyIdentity = extractPostIdentityFromVideo(video);
  const primaryId = primaryEvidence ? primaryEvidence.id : (legacyIdentity.id || null);
  const identitySource = mapIdentitySourceToLegacy(primaryEvidence) || legacyIdentity.identitySource || 'url';
  const domContext = buildExtractorDomContext(snapshot);

  const extractorPromise = platform
    ? lookupPageExtractor({
        platform,
        id: primaryId,
        identitySource,
        url: location.href,
        fingerprint,
        refresh: false,
        domContext
      }, 5000)
    : Promise.resolve(null);
  const networkPromise = (platform || !directData)
    ? requestNetworkCandidates(3000)
    : Promise.resolve({ candidates: [] });
  const [extReply, netReply] = await Promise.all([extractorPromise, networkPromise]);

  let extractorCandidates = normalizeExtractorCandidates(extReply, platform);
  const networkCandidates = netReply && Array.isArray(netReply.candidates) ? netReply.candidates : [];
  const directCandidates = directData ? [{
    ...directData,
    platform: platform || location.hostname,
    candidateSource: 'dom-direct',
    domDirect: true,
    identitySource,
    identityId: primaryId || legacyIdentity.id || null,
    postId: primaryEvidence && primaryEvidence.kind === 'post' ? primaryId : null,
    mediaId: primaryEvidence && primaryEvidence.kind === 'media' ? primaryId : null,
    assetId: primaryId || null,
    sourcePath: 'extractor'
  }] : [];

  let resolution = resolver.resolve({
    platform,
    snapshot,
    extractorCandidates,
    networkCandidates,
    directCandidates
  });
  let stage = 'initial';

  // Medium confidence is explicitly defined as "needs evidence": attempt one additional resolution pass.
  if (resolution.status === resolver.STATUS.NEEDS_EVIDENCE && platform && !(extReply && extReply.conflict)) {
    try {
      const refreshReply = await lookupPageExtractor({
        platform,
        id: primaryId,
        identitySource,
        url: location.href,
        fingerprint,
        refresh: true,
        domContext,
        record: {
          identityId: primaryId,
          permalink: legacyIdentity.permalink || null,
          platform
        }
      }, 6000);
      const refreshCandidates = normalizeExtractorCandidates(refreshReply, platform);
      if (refreshCandidates.length) {
        extractorCandidates = extractorCandidates.concat(refreshCandidates);
        resolution = resolver.resolve({
          platform,
          snapshot,
          extractorCandidates,
          networkCandidates,
          directCandidates
        });
        stage = 'refresh';
      }
    } catch {}
  }
  resolution.diagnostics.stage = stage;

  if (resolution.status === resolver.STATUS.RESOLVED && resolution.selected) {
    const selected = resolution.selected;
    const safeSnapshot = resolver.buildSelectionSnapshot({ snapshot, result: resolution });
    const finalIdentitySource = selected.identitySource || identitySource;
    const sources = Array.isArray(selected.candidateSources) ? selected.candidateSources : [selected.candidateSource];
    const hasExtractorSource = sources.some((s) => s === 'extractor' || s === 'dom-direct');
    const sourcePath = selected.sourcePath || (hasExtractorSource
      ? (finalIdentitySource === 'dom-permalink' && platform ? 'feed' : 'extractor')
      : 'sniffer');

    if (sourcePath === 'sniffer') {
      console.warn('[Media Collector] Identity resolved using network candidate (sniffer source path)', {
        confidence: resolution.confidence,
        score: resolution.score,
        selectedKey: selected.canonicalMediaKey,
        url: resolver.redactUrl(selected.url)
      });
    } else {
      console.info('[Media Collector] Identity resolved', {
        platform: selected.platform || platform,
        identitySource: finalIdentitySource,
        identityId: selected.identityId,
        mediaId: selected.mediaId,
        postId: selected.postId,
        confidence: resolution.confidence,
        score: resolution.score,
        sources,
        extractedBy: selected.extractedBy || null
      });
    }

    const payload = {
      action: 'addImage',
      type: 'video',
      url: selected.url,
      variants: selected.variants,
      platform: selected.platform || platform || location.hostname,
      sourcePath,
      identitySource: finalIdentitySource,
      identityId: selected.identityId || primaryId || legacyIdentity.id || null,
      postId: selected.postId || (primaryEvidence && primaryEvidence.kind === 'post' ? primaryId : null),
      mediaId: selected.mediaId || (primaryEvidence && primaryEvidence.kind === 'media' ? primaryId : null),
      assetId: selected.assetId || selected.canonicalMediaKey || primaryId || null,
      canonicalMediaKey: selected.canonicalMediaKey,
      identityKey: selected.canonicalMediaKey,
      audioUrl: selected.audioUrl || null,
      streamType: selected.streamType || null,
      isDash: Boolean(selected.isDash),
      hasAudio: selected.hasAudio !== false,
      audioPending: Boolean(selected.audioPending),
      quality: selected.quality || null,
      duration: selected.duration || snapshot.element.duration || null,
      width: selected.width || snapshot.element.videoWidth || null,
      height: selected.height || snapshot.element.videoHeight || null,
      poster: selected.poster || snapshot.element.poster || fingerprint.poster || null,
      dashUrl: selected.dashUrl || null,
      permalink: selected.permalink || legacyIdentity.permalink || null,
      requiresPageContext: Boolean(selected.requiresPageContext),
      source: selected.source || location.hostname,
      pageUrl: location.href,
      selectionSnapshot: safeSnapshot,
      identityDiagnostics: resolution.diagnostics,
      resolvedConfidence: resolution.confidence,
      resolvedScore: resolution.score,
      resolvedAt: Date.now()
    };

    return await new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (res) => {
          if (chrome.runtime.lastError || !res) {
            resolve({ success: false, status: 'unresolved', reason: chrome.runtime.lastError ? chrome.runtime.lastError.message : 'background did not respond', resolution });
          } else {
            resolve({
              success: res.success !== false || Boolean(res.duplicate),
              duplicate: Boolean(res.duplicate),
              conflict: Boolean(res.conflict),
              reason: res.reason || (res.duplicate ? 'This video is already in the gallery' : null),
              resolution,
              payload
            });
          }
        });
      } catch (err) {
        resolve({ success: false, status: 'unresolved', reason: String(err && err.message ? err.message : err), resolution });
      }
    });
  }

  const diag = resolution.diagnostics || {};
  const status = resolution.status;
  const message = status === resolver.STATUS.CONFLICT
    ? 'Conflicting video identity evidence — refusing to collect the wrong video.'
    : (status === resolver.STATUS.NEEDS_EVIDENCE
      ? 'Could not reliably identify this video (ambiguous evidence). Try selecting it again or use the popup list.'
      : 'No reliable video identity found for the selected element.');
  console.warn('[Media Collector] Identity resolution did not select a candidate', {
    status,
    confidence: resolution.confidence,
    score: resolution.score,
    reason: diag.selectedReason || message,
    rulesApplied: diag.rulesApplied,
    candidatesEvaluated: diag.candidatesEvaluated,
    candidatesCompatible: diag.candidatesCompatible,
    contradictions: diag.contradictions
  });
  return {
    success: false,
    status,
    conflict: status === resolver.STATUS.CONFLICT,
    reason: message,
    diagnostics: diag,
    resolution
  };
}

function matchPlatformLinkId(href, platform) {
  const h = String(href || '');
  switch (platform) {
    case 'instagram': {
      const m = h.match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);
      return m ? m[1] : null;
    }
    case 'facebook': {
      const m = h.match(/\/(?:reel|videos|posts|permalink)\/(\d+)/);
      if (m) return m[1];
      const gm = h.match(/\/groups\/[^/]+\/(?:posts|permalink)\/(\d+)/);
      if (gm) return gm[1];
      const q = h.match(/[?&](?:v|story_fbid)=(\d+)/);
      return q ? q[1] : null;
    }
    case 'threads': {
      const m = h.match(/\/(?:post|t)\/([A-Za-z0-9_-]+)/);
      return m ? m[1] : null;
    }
    case 'tiktok': {
      const m = h.match(/\/video\/(\d+)/);
      return m ? m[1] : null;
    }
    case 'x': {
      const m = h.match(/\/status\/(\d+)/);
      return m ? m[1] : null;
    }
    case 'reddit': {
      const m = h.match(/\/comments\/([a-z0-9]+)/i);
      return m ? m[1] : null;
    }
    case 'pinterest': {
      const m = h.match(/\/pin\/(\d+)/);
      return m ? m[1] : null;
    }
    case 'linkedin': {
      const m = h.match(/(?:activity|ugcPost)[:-](\d+)/i) || h.match(/activity-(\d+)-/i);
      return m ? m[1] : null;
    }
    default:
      return null;
  }
}

function extractPostIdentityFromVideo(video) {
  const platform = detectPlatformFromHost(location.hostname);
  if (!platform) return { platform: null, id: null, identitySource: 'url', permalink: null };
  const collector = getIdentityCollector();
  if (collector && video && video.tagName === 'VIDEO') {
    const snapshot = collector.snapshotVideo(video, { platform });
    const ev = pickPrimaryIdentityEvidence(snapshot);
    if (ev) {
      return {
        platform,
        id: ev.id,
        identitySource: mapIdentitySourceToLegacy(ev),
        permalink: ev.redactedHref || location.href
      };
    }
  }
  const urlId = matchPlatformLinkId(location.href, platform);
  if (urlId) return { platform, id: urlId, identitySource: 'url', permalink: location.href };
  return { platform, id: null, identitySource: 'url', permalink: null };
}

let mcMessageSeq = 0;
function lookupPageExtractor(payload, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const requestId = `mc_${Date.now()}_${++mcMessageSeq}_${Math.random().toString(36).slice(2, 6)}`;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('message', onReply);
    };
    const onReply = (ev) => {
      if (ev.source !== window || !ev.data || ev.data.type !== 'MC_LOOKUP_MEDIA_RESULT') return;
      if (ev.data.requestId !== requestId || settled) return;
      settled = true;
      cleanup();
      resolve(ev.data);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    }, timeoutMs);
    window.addEventListener('message', onReply);
    window.postMessage({ type: 'MC_LOOKUP_MEDIA', requestId, ...payload }, '*');
  });
}

function pageFetchInPage(url, opts = {}, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const requestId = `mcfetch_${Date.now()}_${++mcMessageSeq}_${Math.random().toString(36).slice(2, 6)}`;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('message', onReply);
    };
    const onReply = (ev) => {
      if (ev.source !== window || !ev.data || ev.data.type !== 'MC_FETCH_RESOURCE_RESULT') return;
      if (ev.data.requestId !== requestId || settled) return;
      settled = true;
      cleanup();
      resolve(ev.data);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: false, error: 'Page-context fetch timed out', via: 'page' });
    }, timeoutMs);
    window.addEventListener('message', onReply);
    window.postMessage({ type: 'MC_FETCH_RESOURCE', requestId, url, headers: opts.headers || {} }, '*');
  });
}

function isDirectVideoUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("blob:") || url.startsWith("data:")) return false;
  const clean = url.split("?")[0].split("#")[0];
  return /\.(mp4|webm|mov)$/i.test(clean);
}

function getVideoExtLabel(url, mimeType = "") {
  const clean = (url || "").split("?")[0].split("#")[0];
  const extMatch = clean.match(/\.(mp4|webm|mov)$/i);
  if (extMatch) return extMatch[1].toUpperCase();
  if (/webm/i.test(mimeType)) return "WEBM";
  if (/quicktime|mov/i.test(mimeType)) return "MOV";
  if (/mp4/i.test(mimeType)) return "MP4";
  return "Source";
}

function parseVideoHeight(el, fallbackHeight) {
  if (el) {
    for (const attr of ["data-res", "data-quality", "size", "label"]) {
      const val = el.getAttribute(attr);
      if (val) {
        const m = val.match(/(\d{3,4})p?/i);
        if (m) return parseInt(m[1], 10);
      }
    }
  }
  return fallbackHeight && fallbackHeight > 0 ? Math.round(fallbackHeight) : null;
}

function captureVideoFrame(video) {
  try {
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
    const maxW = 480;
    const scale = Math.min(1, maxW / video.videoWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.72);
  } catch {
    return null;
  }
}

function extractVideoData(video) {
  if (!video || video.tagName !== "VIDEO") return null;

  const candidates = [];
  const videoHeight = video.videoHeight || 0;
  const videoWidth = video.videoWidth || 0;

  // Skip blob: currentSrc if there are no direct <source> URLs
  const sources = Array.from(video.querySelectorAll("source"));
  sources.forEach((source) => {
    const raw = source.getAttribute("src");
    if (!raw) return;
    const resolved = resolveUrl(raw);
    if (!resolved || !isDirectVideoUrl(resolved)) return;
    const h = parseVideoHeight(source, null);
    const label = h ? `${h}p` : getVideoExtLabel(resolved, source.getAttribute("type") || "");
    candidates.push({ url: resolved, label, score: h || 100 });
  });

  const currentResolved = resolveUrl(video.currentSrc);
  if (currentResolved && isDirectVideoUrl(currentResolved)) {
    const h = parseVideoHeight(video, videoHeight);
    const label = h ? `${h}p` : getVideoExtLabel(currentResolved);
    candidates.push({ url: currentResolved, label, score: h || 120 });
  }

  const attrResolved = resolveUrl(video.getAttribute("src"));
  if (attrResolved && isDirectVideoUrl(attrResolved)) {
    const h = parseVideoHeight(video, videoHeight);
    const label = h ? `${h}p` : getVideoExtLabel(attrResolved);
    candidates.push({ url: attrResolved, label, score: h || 110 });
  }

  if (candidates.length === 0) return null;

  // Dedup by exact URL, keeping highest score
  const urlMap = new Map();
  candidates.forEach((c) => {
    if (!urlMap.has(c.url) || urlMap.get(c.url).score < c.score) {
      urlMap.set(c.url, c);
    }
  });

  const variants = Array.from(urlMap.values())
    .sort((a, b) => b.score - a.score)
    .map((c) => ({ url: c.url, label: c.label }));

  const poster = resolveUrl(video.poster) || captureVideoFrame(video);
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;

  return {
    url: variants[0].url,
    variants,
    poster,
    duration,
    width: videoWidth > 0 ? videoWidth : null,
    height: videoHeight > 0 ? videoHeight : null,
    source: window.location.hostname
  };
}

function findNearestPosterImg(video) {
  let parent = video.parentElement;
  for (let i = 0; i < 4 && parent; i++) {
    const img = parent.querySelector("img");
    if (img) {
      const src = resolveUrl(img.currentSrc || img.src);
      if (src && !src.startsWith("data:image/svg")) return src;
    }
    parent = parent.parentElement;
  }
  return null;
}

function buildVideoFingerprint(video) {
  const rect = video.getBoundingClientRect();
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const visibleW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
  const visibleH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
  const area = Math.max(1, rect.width * rect.height);
  const visibility = Math.min(1, (visibleW * visibleH) / area);
  const collector = getIdentityCollector();
  const state = collector ? collector.getElementState(video) : null;
  return {
    duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null,
    videoWidth: video.videoWidth || 0,
    videoHeight: video.videoHeight || 0,
    currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    paused: Boolean(video.paused),
    muted: Boolean(video.muted || video.volume === 0),
    playing: !video.paused && !video.ended && video.readyState >= 2,
    visibleSince: (state && state.firstSeenAt) || (video.dataset.mcVisibleSince ? Number(video.dataset.mcVisibleSince) : Date.now()),
    firstSeenAt: state ? state.firstSeenAt : null,
    lastActivityAt: state ? state.lastActivityAt : null,
    lastPlayedAt: state ? state.lastPlayedAt : null,
    elementToken: state ? state.token : null,
    visibility,
    poster: resolveUrl(video.poster) || captureVideoFrame(video) || findNearestPosterImg(video),
    pageUrl: location.href
  };
}

function sendVideoToBackground(data) {
  chrome.runtime.sendMessage({
    action: "addImage",
    type: "video",
    url: data.url,
    variants: data.variants,
    poster: data.poster,
    duration: data.duration,
    width: data.width,
    height: data.height,
    platform: data.platform || detectPlatformFromHost(location.hostname) || location.hostname,
    sourcePath: data.sourcePath || "extractor",
    identitySource: data.identitySource || "url",
    identityId: data.identityId || null,
    assetId: data.assetId || data.identityId || null,
    audioUrl: data.audioUrl || null,
    streamType: data.streamType || null,
    isDash: Boolean(data.isDash),
    hasAudio: data.hasAudio !== false,
    quality: data.quality || null,
    dashUrl: data.dashUrl || null,
    permalink: data.permalink || null,
    requiresPageContext: Boolean(data.requiresPageContext),
    source: data.source || window.location.hostname,
    pageUrl: location.href
  });
}

function ensureVideoOverlayBtn() {
  if (videoOverlayBtn) return videoOverlayBtn;
  videoOverlayBtn = document.createElement("button");
  videoOverlayBtn.type = "button";
  videoOverlayBtn.className = "mc-video-collect-btn";
  videoOverlayBtn.innerHTML = VIDEO_BTN_DEFAULT_HTML;

  videoOverlayBtn.addEventListener("mouseenter", () => {
    clearTimeout(videoHideTimer);
  });
  videoOverlayBtn.addEventListener("mouseleave", () => {
    scheduleHideVideoBtn();
  });
  videoOverlayBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const collector = getIdentityCollector();
    let video = activeVideoEl && activeVideoEl.isConnected ? activeVideoEl : null;
    if (!video && collector) video = collector.getVideoAtLastPointer();
    if (!video) {
      showIdentityStatus('Selected video element is no longer available — hover the video and try again.', true);
      return;
    }

    const showSuccess = () => {
      clearTimeout(videoResetTimer);
      videoOverlayBtn.classList.add("success");
      videoOverlayBtn.classList.remove("error");
      videoOverlayBtn.innerHTML = VIDEO_BTN_SUCCESS_HTML;
      videoResetTimer = setTimeout(() => {
        videoOverlayBtn.classList.remove("success");
        videoOverlayBtn.innerHTML = VIDEO_BTN_DEFAULT_HTML;
      }, 2000);
    };

    const showFailure = (result) => {
      const msg = (result && result.reason) || 'Could not reliably identify this video';
      showIdentityStatus(msg, true);
      videoOverlayBtn.title = msg;
      videoOverlayBtn.classList.add("error");
      setTimeout(() => {
        if (videoOverlayBtn) videoOverlayBtn.classList.remove("error");
      }, 1600);
    };

    resolveAndCollectVideo(video).then((result) => {
      if (result && result.success) {
        showSuccess();
        if (result.duplicate) {
          videoOverlayBtn.title = 'This video is already in the gallery';
          showIdentityStatus('This video is already in the gallery.', false);
        } else {
          const r = result.resolution;
          const src = result.payload && result.payload.sourcePath ? result.payload.sourcePath : '';
          videoOverlayBtn.title = `Collected [${r.confidence}] score ${r.score}${src ? ' · ' + src : ''}`;
          if (src === 'sniffer') {
            showIdentityStatus('Collected via network candidate match — verify in gallery.', false);
          }
        }
      } else {
        showFailure(result);
      }
    }).catch((err) => {
      console.error('[Media Collector] Video identity resolution failed:', err);
      showFailure({ reason: 'Video identity resolution failed' });
    });
  });

  document.body.appendChild(videoOverlayBtn);
  return videoOverlayBtn;
}

function positionVideoOverlayBtn(video) {
  if (!videoOverlayBtn || !video) return;
  const rect = video.getBoundingClientRect();
  if (rect.width < 80 || rect.height < 60) {
    videoOverlayBtn.classList.remove("visible");
    return;
  }
  const btnWidth = videoOverlayBtn.offsetWidth || 86;
  videoOverlayBtn.style.top = `${Math.max(6, rect.top + 10)}px`;
  videoOverlayBtn.style.left = `${Math.max(6, rect.right - btnWidth - 10)}px`;
}

function scheduleHideVideoBtn() {
  clearTimeout(videoHideTimer);
  videoHideTimer = setTimeout(() => {
    if (videoOverlayBtn) videoOverlayBtn.classList.remove("visible");
    activeVideoEl = null;
  }, 120);
}

function bindVideoElement(video) {
  // Handled globally via delegated mousemove + elementsFromPoint below (SPA-safe).
  if (video && !video.dataset.mcVideoBound) {
    video.dataset.mcVideoBound = "1";
  }
  if (video && video.tagName === "VIDEO") {
    try {
      const collector = getIdentityCollector();
      if (collector) collector.bindVideo(video);
    } catch {}
  }
}

function scanForVideos(root = document) {
  if (!root || !root.querySelectorAll) return;
  root.querySelectorAll("video").forEach(bindVideoElement);
}

scanForVideos();

const videoObserver = new MutationObserver((mutations) => {
  for (const m of mutations) {
    if (m.type === 'attributes' && m.target && m.target.tagName === 'VIDEO') {
      try {
        const collector = getIdentityCollector();
        if (collector) collector.noteAttributeChange(m.target);
      } catch {}
      continue;
    }
    for (const node of m.addedNodes) {
      if (node.nodeType !== 1) continue;
      if (node.tagName === "VIDEO") bindVideoElement(node);
      else if (node.querySelectorAll) scanForVideos(node);
    }
  }
});

videoObserver.observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["src", "poster"]
});

// Robust delegated hover detection: pierces Meta's transparent overlay layers
let lastHoverCheck = 0;
let checkingDetectedFor = null;

function isPointInRect(x, y, rect) {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function findVideoAtPoint(e) {
  const path = typeof e.composedPath === "function" ? e.composedPath() : [];
  for (const node of path) {
    if (node && node.tagName === "VIDEO") return node;
  }
  const els = document.elementsFromPoint ? document.elementsFromPoint(e.clientX, e.clientY) : [];
  for (const el of els) {
    if (el && el.tagName === "VIDEO") return el;
  }
  return null;
}

document.addEventListener("mousemove", (e) => {
  const now = Date.now();
  if (now - lastHoverCheck < 80) return;
  lastHoverCheck = now;
  try {
    const collector = getIdentityCollector();
    if (collector) collector.updatePointer(e);
  } catch {}

  // Keep button visible if cursor is inside the button or active video rect
  if (activeVideoEl && videoOverlayBtn?.classList.contains("visible")) {
    const vRect = activeVideoEl.getBoundingClientRect();
    const bRect = videoOverlayBtn.getBoundingClientRect();
    if (isPointInRect(e.clientX, e.clientY, bRect) || isPointInRect(e.clientX, e.clientY, vRect)) {
      positionVideoOverlayBtn(activeVideoEl);
      return;
    }
  }

  const video = findVideoAtPoint(e);
  if (!video) {
    if (videoOverlayBtn) videoOverlayBtn.classList.remove("visible");
    activeVideoEl = null;
    return;
  }

  if (extractVideoData(video)) {
    delete video.dataset.mcUseDetected;
    activeVideoEl = video;
    const btn = ensureVideoOverlayBtn();
    btn.style.zIndex = "2147483647";
    positionVideoOverlayBtn(video);
    btn.classList.add("visible");
    return;
  }

  // Supported platforms: always offer Collect even before the sniffer sees a media request,
  // because identity is resolved from the post/extractor first (sniffer is last resort).
  if (detectPlatformFromHost(location.hostname)) {
    video.dataset.mcUseDetected = "1";
    activeVideoEl = video;
    const btn = ensureVideoOverlayBtn();
    btn.style.zIndex = "2147483647";
    positionVideoOverlayBtn(video);
    btn.classList.add("visible");
    return;
  }

  // Blob / MSE video on other sites: show button if background has ANY detected item for this tab
  if (checkingDetectedFor === video) return;
  checkingDetectedFor = video;
  chrome.runtime.sendMessage({ action: "hasDetectedMedia" }, (res) => {
    checkingDetectedFor = null;
    if (chrome.runtime.lastError || !res || res.count === 0) return;
    video.dataset.mcUseDetected = "1";
    activeVideoEl = video;
    const btn = ensureVideoOverlayBtn();
    btn.style.zIndex = "2147483647";
    positionVideoOverlayBtn(video);
    btn.classList.add("visible");
  });
}, true);

window.addEventListener("scroll", () => {
  if (activeVideoEl && videoOverlayBtn?.classList.contains("visible")) {
    positionVideoOverlayBtn(activeVideoEl);
  }
}, true);

window.addEventListener("resize", () => {
  if (activeVideoEl && videoOverlayBtn?.classList.contains("visible")) {
    positionVideoOverlayBtn(activeVideoEl);
  }
});
