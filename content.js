let dropContainer = null;
let isDragging = false;
let draggedImageUrl = null;
let draggedImageVariants = null;
let draggedImageMeta = null;
let pointerDragState = null;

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

  dropContainer.addEventListener("dragenter", (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  dropContainer.addEventListener("dragover", (e) => {
    e.preventDefault();
    e.stopPropagation();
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
    e.stopPropagation();
    dropContainer.classList.remove("drag-active");

    const imageUrl =
      draggedImageUrl ||
      e.dataTransfer.getData("text/uri-list") ||
      e.dataTransfer.getData("text/plain");

    if (imageUrl) {
      submitDraggedImage(imageUrl, draggedImageVariants, draggedImageMeta);
      resetDragData();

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

function resetDragData() {
  isDragging = false;
  draggedImageUrl = null;
  draggedImageVariants = null;
  draggedImageMeta = null;
  pointerDragState = null;
}

function submitDraggedImage(imageUrl, variants, meta) {
  if (!imageUrl) return;
  const payload = {
    action: "addImage",
    url: imageUrl,
    variants: (Array.isArray(variants) && variants.length) ? variants : [{ url: imageUrl, label: "Source" }],
    source: window.location.hostname
  };
  if (meta && typeof meta === "object") {
    for (const key of ["platform", "postId", "postUrl", "slideIndex", "slideCount", "pageUrl", "mediaType", "alt", "width", "height"]) {
      if (meta[key] != null) payload[key] = meta[key];
    }
  }
  chrome.runtime.sendMessage(payload);
}

function isInstagramHost() {
  return detectPlatformFromHost(location.hostname) === "instagram";
}

function getInstagramPostRoot(img) {
  if (!img || !img.closest) return null;
  return img.closest('article, [role="article"]') || img.closest("main") || null;
}

function getInstagramCarouselTrack(img, root) {
  if (!img) return null;
  // Instagram carousels render slides as <li> children of a <ul> track.
  let ul = img.closest("ul");
  while (ul && ul !== root && ul !== document.body) {
    const slides = Array.from(ul.children || []);
    const mediaSlides = slides.filter((el) => el && el.querySelector && el.querySelector("img, video"));
    if (mediaSlides.length >= 2) {
      const slide = (img.closest("li") && ul.contains(img.closest("li"))) ? img.closest("li") : mediaSlides.find((el) => el.contains(img)) || null;
      if (slide) return { slides, slide };
    }
    ul = ul.parentElement ? ul.parentElement.closest("ul") : null;
  }
  // Generic fallback for non-<ul> carousel tracks: parent has multiple media slide children.
  let node = img;
  for (let depth = 0; node && node !== root && node !== document.body && depth < 10; depth++, node = node.parentElement) {
    const parent = node.parentElement;
    if (!parent) break;
    const siblings = Array.from(parent.children || []).filter((el) => el && el.querySelector && el.querySelector("img, video"));
    if (siblings.length < 2 || !siblings.includes(node)) continue;
    const largeMediaSiblings = siblings.filter((el) => {
      const media = el.querySelector && (el.querySelector("img") || el.querySelector("video"));
      if (!media || !media.getBoundingClientRect) return false;
      const r = media.getBoundingClientRect();
      return r.width >= 120 && r.height >= 120;
    });
    if (largeMediaSiblings.length >= 2) {
      return { slides: Array.from(parent.children || []), slide: node };
    }
  }
  return null;
}

function getInstagramPostInfo(img, root) {
  let postId = null;
  let postUrl = null;
  const scope = root || document;
  try {
    for (const a of scope.querySelectorAll('a[href]')) {
      const href = a.getAttribute("href") || "";
      const m = href.match(/(?:^|\/)(?:p|reel|tv)\/([A-Za-z0-9_-]+)/);
      if (m) {
        postId = m[1];
        postUrl = resolveUrl(href) || href;
        break;
      }
    }
  } catch {}
  if (!postId) {
    const m = String(location.pathname || "").match(/\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/);
    if (m) {
      postId = m[1];
      postUrl = location.origin + location.pathname;
    }
  }
  return { postId, postUrl };
}

function isInstagramEligibleImage(img) {
  if (!isInstagramHost() || !img || img.tagName !== "IMG" || !img.isConnected) return false;
  if (img.closest && img.closest("header, nav, footer")) return false;
  const root = getInstagramPostRoot(img);
  if (!root) return false;
  let rect;
  try { rect = img.getBoundingClientRect(); } catch { return false; }
  if (!rect || rect.width < 120 || rect.height < 120) return false;
  const alt = String(img.getAttribute("alt") || "");
  if (/profile picture|profile photo/i.test(alt)) return false;
  // Exclude profile/avatar/story links; post links (/p/, /reel/, /tv/) are allowed.
  const link = img.closest && img.closest("a[href]");
  if (link) {
    const href = link.getAttribute("href") || "";
    if (/\/(?:stories|explore\/people|direct)\//.test(href)) return false;
    if (/^\/[A-Za-z0-9_.]+\/?$/.test(href) && !/^\/(?:p|reel|tv)\//.test(href)) return false;
  }
  return true;
}

function getInstagramCarouselMeta(img) {
  const root = getInstagramPostRoot(img);
  const info = getInstagramPostInfo(img, root);
  const track = getInstagramCarouselTrack(img, root);
  let slideIndex = 0;
  let slideCount = 1;
  if (track) {
    const slide = track.slide || img.closest("li") || img;
    slideIndex = Math.max(0, track.slides.indexOf(slide));
    slideCount = Math.max(1, track.slides.length);
  }
  return {
    platform: "instagram",
    postId: info.postId,
    postUrl: info.postUrl,
    slideIndex,
    slideCount,
    pageUrl: location.href,
    mediaType: "image"
  };
}

function getInstagramDragImageFromEventTarget(target) {
  if (!target || !isInstagramHost()) return null;
  if (target.tagName === "IMG") {
    return isInstagramEligibleImage(target) ? target : null;
  }
  const closestImg = target.closest ? target.closest("img") : null;
  if (closestImg) {
    return isInstagramEligibleImage(closestImg) ? closestImg : null;
  }
  // Click/drag target may be a React overlay sibling inside the slide.
  let scope = target.closest ? target.closest('li, [role="button"], div') : null;
  for (let depth = 0; scope && scope !== document.body && depth < 4; depth++, scope = scope.parentElement) {
    const imgs = Array.from(scope.querySelectorAll ? scope.querySelectorAll("img") : []).filter(isInstagramEligibleImage);
    if (imgs.length === 1) return imgs[0];
    if (imgs.length > 1) break;
  }
  return null;
}

function markInstagramImageDragReady(img) {
  if (!img) return;
  try {
    img.draggable = true;
    img.setAttribute("draggable", "true");
    img.style.setProperty("-webkit-user-drag", "element", "important");
    img.dataset.mcDragReady = "1";
  } catch {}
}

function startDragStateForImage(img, metaOverride = null) {
  if (!img) return null;
  const result = extractAllVariants(img);
  if (!result || !result.variants || result.variants.length === 0) return null;
  const meta = metaOverride || (isInstagramEligibleImage(img) ? getInstagramCarouselMeta(img) : null);
  isDragging = true;
  draggedImageUrl = result.variants[0].url;
  draggedImageVariants = result.variants;
  draggedImageMeta = meta;
  showDropContainer();
  return { url: draggedImageUrl, variants: draggedImageVariants, meta };
}

function updatePointerDragOver(x, y) {
  if (!dropContainer) return;
  const rect = dropContainer.getBoundingClientRect();
  const inside = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  dropContainer.classList.toggle("drag-active", inside);
}

function completePointerDragDrop(state, dropImage = true) {
  if (dropImage && state) {
    const url = state.url || draggedImageUrl;
    const variants = state.variants || draggedImageVariants;
    const meta = state.meta || draggedImageMeta;
    if (url) {
      submitDraggedImage(url, variants, meta);
      if (dropContainer) {
        dropContainer.classList.add("capture-success");
        setTimeout(() => {
          if (dropContainer) {
            dropContainer.classList.remove("capture-success");
            hideDropContainer();
          }
        }, 480);
      }
    }
  }
  resetDragData();
  if (dropImage && dropContainer) dropContainer.classList.remove("drag-active");
  if (!dropImage) setTimeout(hideDropContainer, 80);
}

window.addEventListener("pointerdown", (e) => {
  if (!isInstagramHost() || e.button !== 0 || e.pointerType === "touch") return;
  const img = getInstagramDragImageFromEventTarget(e.target);
  if (!img) return;
  markInstagramImageDragReady(img);
  pointerDragState = {
    pointerId: e.pointerId,
    img,
    startX: e.clientX,
    startY: e.clientY,
    active: false,
    state: null
  };
}, true);

window.addEventListener("pointermove", (e) => {
  const st = pointerDragState;
  if (!st) return;
  if (st.pointerId != null && e.pointerId != null && st.pointerId !== e.pointerId) return;
  if (st.active) {
    if (e.cancelable) e.preventDefault();
    updatePointerDragOver(e.clientX, e.clientY);
    return;
  }
  const dx = e.clientX - st.startX;
  const dy = e.clientY - st.startY;
  if (Math.hypot(dx, dy) < 8) return;
  if (!st.img || !st.img.isConnected) { pointerDragState = null; return; }
  // Extension-controlled drag fallback for sites that block native image dragging.
  const dragState = startDragStateForImage(st.img);
  if (!dragState) { pointerDragState = null; return; }
  st.active = true;
  st.state = dragState;
  if (e.cancelable) e.preventDefault();
  updatePointerDragOver(e.clientX, e.clientY);
}, true);

window.addEventListener("pointerup", (e) => {
  const st = pointerDragState;
  if (!st) return;
  if (st.pointerId != null && e.pointerId != null && st.pointerId !== e.pointerId) return;
  pointerDragState = null;
  if (!st.active) return;
  const rect = dropContainer ? dropContainer.getBoundingClientRect() : null;
  const inside = rect && e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
  if (inside) {
    e.preventDefault();
    if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
    completePointerDragDrop(st.state, true);
  } else {
    completePointerDragDrop(st.state, false);
  }
}, true);

window.addEventListener("pointercancel", () => {
  if (!pointerDragState) return;
  const st = pointerDragState;
  pointerDragState = null;
  if (st && st.active) completePointerDragDrop(st.state, false);
});

// Native drag for Instagram post/carousel images: enable draggable (Instagram
// often sets draggable="false"/-webkit-user-drag:none) and stop the site's own
// dragstart cancellation from blocking the user's drag.
window.addEventListener("dragstart", (e) => {
  if (!isInstagramHost()) return;
  const img = getInstagramDragImageFromEventTarget(e.target);
  if (!img || !isInstagramEligibleImage(img)) return;
  markInstagramImageDragReady(img);
  const state = startDragStateForImage(img);
  if (!state) return;
  pointerDragState = null;
  if (e.dataTransfer) {
    try {
      e.dataTransfer.effectAllowed = "copy";
      e.dataTransfer.setData("text/uri-list", state.url);
      e.dataTransfer.setData("text/plain", state.url);
    } catch {}
  }
  if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
}, true);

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
    if (isInstagramHost()) {
      const img = getInstagramDragImageFromEventTarget(targetEl);
      if (!img || !isInstagramEligibleImage(img)) return;
      markInstagramImageDragReady(img);
      startDragStateForImage(img);
      return;
    }
    if (targetEl && targetEl.tagName === "IMG") {
      startDragStateForImage(targetEl);
    }
  },
  true,
);

document.addEventListener(
  "dragend",
  () => {
    resetDragData();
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
let videoOverlayEl = null;
let videoOverlayShadow = null;
let videoOverlayButtons = null;
let videoOverlayToolbar = null;
let activeVideoEl = null;
let overlayTargetVideo = null;
let overlayVisible = false;
let videoHideTimer = null;
let overlayRafId = null;
let overlayResetTimer = null;
let overlayActionBusy = false;
let overlayActionToken = 0;
let overlayLastPlacement = null;
let overlayPlacementSignature = null;
let overlayToolbarSizes = null;
let overlayAppliedPlacementState = null;
let overlayAppliedHostGeometry = null;
let overlayScopeObserver = null;
let overlayObservedScope = null;

const OverlayGeometry = (typeof window !== "undefined" && window.MediaCollectorOverlayGeometry) || null;
const OVERLAY_LOCAL_Z_INDEX = OverlayGeometry ? OverlayGeometry.LOCAL_Z_INDEX : 3;

const ICON_BOOKMARK = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`;
const ICON_DOWNLOAD = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
const ICON_CHECK = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
const ICON_SPINNER = `<svg class="mc-spin" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.2-8.56"/></svg>`;
const ICON_ALERT = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`;

const COLLECT_BTN_HTML = `${ICON_BOOKMARK}<span>Collect</span>`;
const DOWNLOAD_BTN_HTML = `${ICON_DOWNLOAD}<span>Download</span>`;

const OVERLAY_STYLE_TEXT = `
  :host { all: initial; }
  .mc-toolbar {
    position: absolute;
    top: 0;
    left: 0;
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 6px;
    pointer-events: none;
    direction: ltr;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    z-index: 1;
  }
  .mc-toolbar.mc-vertical {
    flex-direction: column;
    align-items: stretch;
  }
  .mc-toolbar.mc-unplaced {
    visibility: hidden;
  }
  .mc-action {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 30px;
    padding: 0 10px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: rgba(8, 9, 12, 0.76);
    backdrop-filter: blur(14px) saturate(150%);
    -webkit-backdrop-filter: blur(14px) saturate(150%);
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
    color: #f4f4f6;
    font-size: 11.5px;
    font-weight: 600;
    line-height: 1;
    cursor: pointer;
    white-space: nowrap;
    outline: none;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
  }
  .mc-action svg { flex-shrink: 0; }
  .mc-action:hover:not(:disabled),
  .mc-action.is-hover:not(:disabled) {
    background: rgba(17, 18, 22, 0.94);
    border-color: rgba(217, 119, 6, 0.7);
    color: #fbbf24;
  }
  .mc-action:focus-visible {
    border-color: #fbbf24;
    box-shadow: 0 0 0 2px rgba(251, 191, 36, 0.55), 0 6px 18px rgba(0, 0, 0, 0.45);
  }
  .mc-action:disabled {
    opacity: 0.6;
    cursor: wait;
  }
  .mc-action.is-success {
    border-color: rgba(16, 185, 129, 0.75);
    color: #6ee7b7;
    background: rgba(6, 78, 59, 0.78);
  }
  .mc-action.is-error {
    border-color: rgba(239, 68, 68, 0.8);
    color: #fca5a5;
    background: rgba(127, 29, 29, 0.85);
  }
  .mc-action.is-started {
    border-color: rgba(59, 130, 246, 0.8);
    color: #93c5fd;
    background: rgba(30, 58, 138, 0.78);
  }
  .mc-action.is-downloaded {
    border-color: rgba(16, 185, 129, 0.7);
    color: #6ee7b7;
  }
  .mc-spin { animation: mcSpin 0.9s linear infinite; }
  @keyframes mcSpin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  @media (prefers-reduced-motion: reduce) {
    .mc-spin { animation: none; }
  }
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

const INSTAGRAM_RESERVED_PATH_IDS = new Set([
  'audio', 'original_audio', 'music', 'explore', 'search', 'tags', 'direct', 'stories',
  'accounts', 'emails', 'challenge', 'developer', 'legal', 'about', 'privacy', 'terms',
  'reels', 'reel', 'p', 'tv', 'live', 'nametag', 'web', 'directory', 'locations'
]);

// Parses Instagram post/reel/tv links through the URL path only. Auxiliary paths
// such as /reels/audio/<id>/ are not a post identity even though "audio" matches
// a shortcode-shaped segment.
function extractInstagramPostIdFromHref(href) {
  const raw = String(href || '').trim();
  if (!raw) return null;
  let pathname = raw;
  try {
    pathname = new URL(raw, location.href).pathname;
  } catch {
    pathname = raw.split(/[?#]/)[0];
  }
  const m = /^\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(pathname);
  if (!m) return null;
  const id = m[1];
  if (!/^[A-Za-z0-9_-]{4,}$/.test(id)) return null;
  if (INSTAGRAM_RESERVED_PATH_IDS.has(id.toLowerCase())) return null;
  return id;
}

function overlapRectArea(a, b) {
  if (!a || !b) return 0;
  const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return w * h;
}

// A link can be strongly associated with the selected video when it wraps the
// video or is a full-surface click layer painted over it. Small overlay
// thumbnails/preview links in the same card do not qualify.
function isLinkStronglyAssociatedWithVideo(link, video) {
  if (!link || !video || !link.getBoundingClientRect || !video.getBoundingClientRect) return false;
  try {
    if (link === video || (link.contains && link.contains(video)) || (video.contains && video.contains(link))) return true;
    const vr = video.getBoundingClientRect();
    const lr = link.getBoundingClientRect();
    const area = Math.max(1, vr.width * vr.height);
    if (!lr || lr.width <= 0 || lr.height <= 0) return false;
    return overlapRectArea(lr, vr) / area >= 0.5;
  } catch {
    return false;
  }
}

// Secondary association: link lives inside the tight local media shell around
// the selected video (exactly one video; shell bounds closely track the video).
function isLinkInLocalMediaShell(link, video, container) {
  if (!link || !video || !link.getBoundingClientRect || !video.getBoundingClientRect) return false;
  try {
    const vr = video.getBoundingClientRect();
    const videoArea = Math.max(1, vr.width * vr.height);
    let node = link;
    while (node && node !== document.body && node !== document.documentElement) {
      if (node.contains && node.contains(video)) {
        let vids = [];
        try { vids = node.querySelectorAll ? node.querySelectorAll('video') : []; } catch {}
        if (vids.length !== 1) return false;
        const nr = node.getBoundingClientRect();
        if (!nr || nr.width <= 0 || nr.height <= 0) return false;
        const cover = overlapRectArea(nr, vr) / videoArea;
        const areaRatio = (nr.width * nr.height) / videoArea;
        return cover >= 0.85 && areaRatio <= 1.75;
      }
      if (node === container) break;
      node = node.parentElement;
    }
  } catch {}
  return false;
}

function domLinkEvidence(container, patterns, options = {}) {
  const out = [];
  const seen = new Set();
  if (!container || !container.querySelectorAll) return out;
  const links = container.tagName === 'A' ? [container] : Array.from(container.querySelectorAll('a[href]'));
  const filterLink = typeof options.filterLink === 'function' ? options.filterLink : null;
  const matches = [];
  for (const a of links) {
    const href = a.getAttribute('href') || '';
    if (!href || href.startsWith('javascript:')) continue;
    if (filterLink && !filterLink(a, href)) continue;
    for (const p of patterns) {
      let id = null;
      let kind = p.kind;
      if (typeof p.extract === 'function') {
        const found = p.extract(href);
        if (found && found.id != null) {
          id = found.id;
          kind = found.kind || kind;
        }
      } else {
        const m = href.match(p.regex);
        if (m && m[1]) id = m[1];
      }
      if (id == null || id === '') continue;
      matches.push({
        a,
        key: `${kind}|${id}`,
        raw: { id: String(id), kind, href, linkKind: kind, confidence: 'strong' }
      });
    }
  }
  let selected = matches;
  const video = options && options.video;
  if (video && video.tagName === 'VIDEO') {
    const strong = matches.filter((item) => isLinkStronglyAssociatedWithVideo(item.a, video));
    if (strong.length) {
      selected = strong;
    } else {
      const local = matches.filter((item) => isLinkInLocalMediaShell(item.a, video, container));
      if (local.length) selected = local;
    }
  }
  for (const item of selected) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    out.push(item.raw);
  }
  return out;
}

const FACEBOOK_ATTR_RULES = [
  { attr: 'data-video-id', kind: 'media', regex: /^(\d{5,})$/ },
  { attr: 'data-post-id', kind: 'post', regex: /^(\d{5,})$/ },
  { attr: 'post-id', kind: 'post', regex: /^(\d{5,})$/ },
  { attr: 'story_id', kind: 'post', regex: /^(\d{5,})$/ },
  { attr: 'data-id', kind: 'post', regex: /^(\d{5,})$/ }
];

const FACEBOOK_LINK_PATTERNS = [
  { regex: /\/(?:reel|videos)\/(\d+)/, kind: 'media' },
  { regex: /[?&]v=(\d+)/, kind: 'media' },
  { regex: /\/(?:posts|permalink)\/(\d+)/, kind: 'post' },
  { regex: /\/groups\/[^/]+\/(?:posts|permalink)\/(\d+)/, kind: 'post' },
  { regex: /[?&]story_fbid=(\d+)/, kind: 'post' }
];

function summarizeFacebookEvidence(evidenceList) {
  const media = new Set();
  const post = new Set();
  const all = new Set();
  for (const ev of evidenceList || []) {
    if (!ev || ev.id == null) continue;
    const id = String(ev.id);
    if (!id) continue;
    all.add(id);
    if (ev.kind === 'media') media.add(id);
    else post.add(id);
  }
  return { media, post, all, conflict: media.size > 1 || post.size > 1 };
}

function getFacebookNodeEvidence(node) {
  if (!node) return summarizeFacebookEvidence([]);
  return summarizeFacebookEvidence([
    ...domAttrEvidence(node, FACEBOOK_ATTR_RULES),
    ...domLinkEvidence(node, FACEBOOK_LINK_PATTERNS)
  ]);
}

function getFacebookOwnEvidence(node) {
  if (!node) return summarizeFacebookEvidence([]);
  const ownAttrs = domAttrEvidence(node, FACEBOOK_ATTR_RULES);
  const ownLinks = node.tagName === 'A' ? domLinkEvidence(node, FACEBOOK_LINK_PATTERNS) : [];
  return summarizeFacebookEvidence([...ownAttrs, ...ownLinks]);
}

function getDirectChildContaining(parent, descendant) {
  if (!parent || !descendant) return null;
  let node = descendant;
  while (node && node.parentElement && node.parentElement !== parent) {
    node = node.parentElement;
  }
  return node && node.parentElement === parent ? node : null;
}

// Facebook homepage/Reels carousel cards often sit inside a broad data-pagelet
// wrapper containing many adjacent/hidden Reel videos and links. The generic
// container lookup picks that wrapper and gathers every Reel identity, producing
// false "conflicting DOM identity evidence". Scope to the local media card
// around the selected video instead: stop at the first ancestor that has exactly
// one identity associated with this video's branch, and stop before ancestors
// that mix multiple same-kind identities or other video branches.
function findFacebookLocalContainer(video) {
  if (!video || video.tagName !== 'VIDEO') return null;
  let lastSingleVideoNode = null;
  let node = video.parentElement;
  for (let depth = 0; node && node !== document.body && node !== document.documentElement && depth < 12; depth++, node = node.parentElement) {
    let videos = [];
    try { videos = Array.from(node.querySelectorAll('video')); } catch {}
    const videoCount = Math.max(1, videos.length);
    if (videoCount === 1) lastSingleVideoNode = node;

    const groups = getFacebookNodeEvidence(node);
    if (groups.conflict) {
      return lastSingleVideoNode || video.parentElement || node;
    }
    if (groups.all.size > 0) {
      if (videoCount === 1) return node;

      // Identity attributes/links on the ancestor node itself (e.g. an <a>
      // wrapping the video) apply directly to the selected video inside it.
      const ownGroups = getFacebookOwnEvidence(node);
      if (ownGroups.all.size > 0 && !ownGroups.conflict) return node;

      // Multiple videos in the node: only accept if the selected video's own
      // branch carries the same identity (avoids borrowing an adjacent Reel's ID).
      const branch = getDirectChildContaining(node, video);
      if (branch && branch !== node && branch !== video) {
        const branchGroups = getFacebookNodeEvidence(branch);
        if (!branchGroups.conflict && branchGroups.all.size > 0) {
          const shares = [...branchGroups.all].some((id) => groups.all.has(id));
          if (shares) return node;
        }
      }
      return lastSingleVideoNode || video.parentElement || node;
    }
  }
  return lastSingleVideoNode || video.parentElement || null;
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
    extractFromLinks(container, video) {
      return domLinkEvidence(container, [
        {
          kind: 'post',
          extract: (href) => {
            const id = extractInstagramPostIdFromHref(href);
            return id ? { id, kind: 'post' } : null;
          }
        }
      ], { video });
    },
    pageUrlIdentity(href) {
      const id = extractInstagramPostIdFromHref(href);
      return id ? { id, kind: 'post' } : null;
    }
  },
  facebook: {
    containerSelectors: ['article', '[role="article"]', '[data-pagelet]', 'li'],
    findContainer(video) {
      return findFacebookLocalContainer(video);
    },
    extractFromAttributes(el) {
      return domAttrEvidence(el, FACEBOOK_ATTR_RULES);
    },
    extractFromLinks(container, video) {
      return domLinkEvidence(container, FACEBOOK_LINK_PATTERNS, { video });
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
    extractFromAttributes(el, video) {
      const out = domAttrEvidence(el, [
        { attr: 'data-video-id', kind: 'media', regex: /^(\d{6,})$/ },
        { attr: 'data-item-id', kind: 'media', regex: /^(\d{6,})$/ },
        { attr: 'data-aweme-id', kind: 'media', regex: /^(\d{6,})$/ }
      ]);
      // TikTok mounts the feed player on a container whose element id embeds the
      // aweme id (e.g. id="xgplayer-container-7234567890123456789"). This is a
      // structural id (same signal used by open-source TikTok downloaders), not
      // a class-name selector, so it degrades gracefully when absent.
      const checkId = (node) => {
        const idAttr = node && node.id ? String(node.id) : '';
        const m = idAttr.match(/^xgplayer-container-(\d{6,})$/);
        if (m && !out.some((ev) => ev.id === m[1])) {
          out.push({ id: m[1], kind: 'media', attribute: 'id', confidence: 'strong' });
        }
      };
      const checkAwemeAttr = (node) => {
        const aweme = node && node.getAttribute && node.getAttribute('data-aweme-id');
        if (aweme && /^(\d{6,})$/.test(aweme) && !out.some((ev) => ev.id === aweme)) {
          out.push({ id: aweme, kind: 'media', attribute: 'data-aweme-id', confidence: 'strong' });
        }
      };
      checkId(el);
      checkAwemeAttr(el);
      // The player container can sit between the <video> and the logical feed
      // card container, so walk a small ancestor chain from the inspected node.
      try {
        let p = el && el.parentElement;
        for (let i = 0; i < 6 && p; i++) {
          checkId(p);
          checkAwemeAttr(p);
          p = p.parentElement;
        }
      } catch {}
      // Also inspect descendants (scoped to this container only).
      try {
        if (el && el.querySelectorAll) {
          const nodes = el.querySelectorAll('[id^="xgplayer-container-"], [data-aweme-id]');
          for (const node of nodes) {
            checkId(node);
            checkAwemeAttr(node);
          }
        }
      } catch {}
      return out;
    },
    extractFromLinks(container) {
      return domLinkEvidence(container, [
        { regex: /\/video\/(\d+)/, kind: 'media' },
        { regex: /\/photo\/(\d+)/, kind: 'media' }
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
    extractFromLinks(container, video) {
      const patterns = [
        { regex: /\/status\/(\d+)/, kind: 'post' }
      ];
      // Quoted tweets render as a nested <article> inside the outer tweet, and
      // their permalink links must not become identity evidence for the outer
      // tweet's video (they belong to the quoted tweet instead). Only accept
      // links whose own tweet article is the container (or contains it).
      const ownTweet = container || null;
      return domLinkEvidence(container, patterns, {
        video,
        filterLink: (a) => {
          try {
            const owner = a.closest('article, [data-testid="tweet"]');
            if (!owner || !ownTweet) return true;
            if (owner === ownTweet) return true;
            // The link's tweet contains the selected video's tweet container
            // (e.g. video sits in the quoted tweet): the link still applies.
            if (owner.contains(ownTweet)) return true;
            // A nested quoted-tweet article inside our own container: skip.
            return !ownTweet.contains(owner);
          } catch {
            return true;
          }
        }
      });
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

async function resolveAndCollectVideo(video, opts = {}) {
  const autoDownload = Boolean(opts && opts.autoDownload);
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
      autoDownload,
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
              itemId: res.itemId || null,
              downloadState: res.downloadState || null,
              download: res.download || null,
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
      return extractInstagramPostIdFromHref(h);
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

function getOverlayHostForVideo(video) {
  if (OverlayGeometry && typeof OverlayGeometry.chooseOverlayHost === "function") {
    return OverlayGeometry.chooseOverlayHost(video);
  }
  if (!video || video.tagName !== "VIDEO") return null;
  return video.parentElement || null;
}

function setOverlayStyle(el, prop, value) {
  if (!el) return;
  el.style.setProperty(prop, value, "important");
}

function invalidateOverlayToolbarSizes() {
  overlayToolbarSizes = null;
  overlayPlacementSignature = null;
}

function invalidateOverlayPlacementState() {
  overlayLastPlacement = null;
  overlayPlacementSignature = null;
  overlayAppliedPlacementState = null;
  overlayAppliedHostGeometry = null;
  overlayToolbarSizes = null;
}

function resetSingleOverlayButton(btn) {
  if (!btn) return;
  clearTimeout(btn._mcFeedbackTimer);
  btn.classList.remove("is-success", "is-error", "is-started", "is-downloaded");
  const action = btn.dataset.mcAction;
  if (action === "download") {
    btn.innerHTML = DOWNLOAD_BTN_HTML;
    btn.title = "Download video now and add it to the gallery";
    btn.setAttribute("aria-label", "Download video now and add it to the gallery");
  } else {
    btn.innerHTML = COLLECT_BTN_HTML;
    btn.title = "Collect video to gallery without downloading";
    btn.setAttribute("aria-label", "Collect video to gallery without downloading");
  }
  invalidateOverlayToolbarSizes();
}

function resetOverlayButtons(keepDisabled = false) {
  if (!videoOverlayButtons) return;
  resetSingleOverlayButton(videoOverlayButtons.collect);
  resetSingleOverlayButton(videoOverlayButtons.download);
  videoOverlayButtons.collect.disabled = keepDisabled;
  videoOverlayButtons.download.disabled = keepDisabled;
}

function setOverlayButtonsDisabled(disabled) {
  if (!videoOverlayButtons) return;
  videoOverlayButtons.collect.disabled = disabled;
  videoOverlayButtons.download.disabled = disabled;
}

function setOverlayButtonFeedback(btn, html, cls, ms, token) {
  if (!btn) return;
  clearTimeout(btn._mcFeedbackTimer);
  btn.classList.remove("is-success", "is-error", "is-started", "is-downloaded");
  if (cls) btn.classList.add(cls);
  btn.innerHTML = html;
  invalidateOverlayToolbarSizes();
  if (ms) {
    btn._mcFeedbackTimer = setTimeout(() => {
      if (token !== overlayActionToken || overlayActionBusy) return;
      resetSingleOverlayButton(btn);
    }, ms);
  }
}

function ensureVideoOverlay() {
  if (videoOverlayEl && videoOverlayEl.isConnected) return videoOverlayEl;

  videoOverlayButtons = null;
  videoOverlayShadow = null;

  const host = document.createElement("mc-video-overlay");
  host.setAttribute("data-mc-overlay", "1");
  setOverlayStyle(host, "position", "absolute");
  setOverlayStyle(host, "z-index", String(OVERLAY_LOCAL_Z_INDEX));
  setOverlayStyle(host, "left", "0px");
  setOverlayStyle(host, "top", "0px");
  setOverlayStyle(host, "width", "0px");
  setOverlayStyle(host, "height", "0px");
  setOverlayStyle(host, "margin", "0");
  setOverlayStyle(host, "padding", "0");
  setOverlayStyle(host, "border", "0");
  setOverlayStyle(host, "background", "transparent");
  setOverlayStyle(host, "overflow", "visible");
  setOverlayStyle(host, "pointer-events", "none");
  setOverlayStyle(host, "visibility", "hidden");
  setOverlayStyle(host, "opacity", "0");
  setOverlayStyle(host, "transition", "opacity 100ms ease-out");
  setOverlayStyle(host, "display", "block");

  // Stop site-level handlers from seeing interactions aimed at our actions.
  // (Only action buttons are interactive; the host itself is pointer-events:none.)
  host.addEventListener("contextmenu", (e) => e.stopPropagation(), true);

  let shadow;
  try {
    shadow = host.attachShadow({ mode: "open" });
  } catch {
    shadow = null;
  }
  if (!shadow) return null;

  const style = document.createElement("style");
  style.textContent = OVERLAY_STYLE_TEXT;
  shadow.appendChild(style);

  const toolbar = document.createElement("div");
  toolbar.className = "mc-toolbar";
  toolbar.setAttribute("role", "toolbar");
  toolbar.setAttribute("aria-label", "Media Collector video actions");

  const makeBtn = (action, html, title) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `mc-action mc-${action}`;
    btn.dataset.mcAction = action;
    btn.innerHTML = html;
    btn.title = title;
    btn.setAttribute("aria-label", title);
    ["pointerdown", "mousedown", "click", "dblclick", "contextmenu"].forEach((evt) => {
      btn.addEventListener(evt, (e) => {
        // Stop the site from treating our action click as a video/page click.
        e.stopPropagation();
      });
    });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      handleVideoOverlayAction(action, e);
    });
    return btn;
  };

  const collectBtn = makeBtn(
    "collect",
    COLLECT_BTN_HTML,
    "Collect video to gallery without downloading"
  );
  const downloadBtn = makeBtn(
    "download",
    DOWNLOAD_BTN_HTML,
    "Download video now and add it to the gallery"
  );
  toolbar.appendChild(collectBtn);
  toolbar.appendChild(downloadBtn);
  shadow.appendChild(toolbar);

  videoOverlayButtons = { collect: collectBtn, download: downloadBtn };
  videoOverlayToolbar = toolbar;
  videoOverlayShadow = shadow;
  videoOverlayEl = host;
  invalidateOverlayPlacementState();
  return host;
}

const OVERLAY_PROTECTED_CONTROL_SELECTOR = [
  "button",
  "a[href]",
  "[role='button']",
  "[role='link']",
  "[role='menuitem']",
  "[role='tab']",
  "[role='slider']",
  "summary",
  "input",
  "select",
  "textarea",
  "[contenteditable='true']"
].join(",");
const OVERLAY_PROTECTED_LABEL_RE = /more options|options|menu|avatar|profile|username|username|like|comment|share|save|send|follow|next|previous/i;
let overlayProtectedCache = { video: null, regions: [], videoRect: null, dirty: true };

function invalidateOverlayProtectedCache() {
  overlayProtectedCache.dirty = true;
}

function isProtectedRegionVisible(el) {
  if (!el || el.nodeType !== 1) return false;
  try {
    if (el.hidden) return false;
    const style = window.getComputedStyle(el);
    if (!style) return true;
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    if (Number(style.opacity) <= 0.05) return false;
    if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
    if (typeof el.checkVisibility === "function") {
      try {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true })) return false;
      } catch {}
    }
  } catch {}
  return true;
}

function findOverlayPostScope(video) {
  if (!video || !video.closest) return null;
  try {
    return video.closest("article, [role='article']") ||
      video.closest("dialog, [role='dialog']") ||
      null;
  } catch {
    return null;
  }
}

const IG_HOME_FEED_TOOLBAR_PREFERRED_ANCHOR = "bottom-left";
const IG_HOME_FEED_TOOLBAR_INSET = 12;

// Instagram Home Feed only: dedicated Reel/post/tv URLs, fixed/dialog viewers,
// and non-feed pages keep the existing default top-right placement.
function isInstagramHomeFeedToolbarContext(video) {
  if (!video || detectPlatformFromHost(location.hostname) !== "instagram") return false;
  try {
    if (extractInstagramPostIdFromHref(location.href)) return false;
  } catch {}
  try {
    if (video.closest && video.closest("dialog, [role='dialog']")) return false;
    let node = video.parentElement;
    for (let i = 0; node && node !== document.body && node !== document.documentElement && i < 30; i++, node = node.parentElement) {
      let position = "";
      try { position = window.getComputedStyle(node).position; } catch {}
      if (position === "fixed") return false;
    }
  } catch {}
  let path = "/";
  try {
    path = String(location.pathname || "/").replace(/\/+$/, "") || "/";
  } catch {}
  if (path === "/" || path === "/home") return true;
  // Feed fixtures/SPA routes without a dedicated media path: require feed-like
  // sibling post/video structure.
  try {
    const scope = findOverlayPostScope(video);
    let container = scope && scope.parentElement;
    for (let depth = 0; container && container !== document.body && container !== document.documentElement && depth < 6; depth++, container = container.parentElement) {
      let postCount = 0;
      let videoCount = 0;
      try { postCount = container.querySelectorAll("article, [role='article']").length; } catch {}
      try { videoCount = container.querySelectorAll("video").length; } catch {}
      if (postCount > 1 || videoCount > 1) return true;
    }
  } catch {}
  return false;
}

function collectProtectedNativeRegions(video) {
  const out = [];
  if (!video || !video.isConnected) return out;
  const scope = findOverlayPostScope(video);
  if (!scope) return out;
  let videoRect;
  try { videoRect = video.getBoundingClientRect(); } catch { return out; }
  if (!videoRect || videoRect.width <= 0 || videoRect.height <= 0) return out;
  const videoArea = Math.max(1, videoRect.width * videoRect.height);
  const seen = new Set();

  const addRegion = (el, kind) => {
    if (!el || el.nodeType !== 1 || seen.has(el)) return;
    if (el === video || el === videoOverlayEl) return;
    if (el.contains && el.contains(video)) return;
    if (video.contains && video.contains(el)) return;
    if (el.closest && el.closest("mc-video-overlay")) return;
    if (!isProtectedRegionVisible(el)) return;
    let r;
    try { r = el.getBoundingClientRect(); } catch { return; }
    if (!r || r.width <= 0 || r.height <= 0) return;
    if (kind === "control") {
      const overlap = typeof OverlayGeometry !== "undefined" && OverlayGeometry && OverlayGeometry.overlapArea
        ? OverlayGeometry.overlapArea(r, videoRect)
        : Math.max(0, Math.min(r.right, videoRect.right) - Math.max(r.left, videoRect.left)) *
          Math.max(0, Math.min(r.bottom, videoRect.bottom) - Math.max(r.top, videoRect.top));
      // A full-surface link/play layer over the whole media is the site's media
      // click layer (already handled by isLocalMediaOccluder), not a compact
      // native control we must avoid intercepting.
      if (overlap / videoArea >= 0.5) return;
    }
    seen.add(el);
    out.push({
      el,
      kind,
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
    });
  };

  const addHeaderContainer = (el) => {
    if (!el) return;
    addRegion(el, "header");
  };

  try {
    scope.querySelectorAll("header, [role='banner']").forEach((el) => addRegion(el, "header"));
    scope.querySelectorAll(OVERLAY_PROTECTED_CONTROL_SELECTOR).forEach((el) => addRegion(el, "control"));
    scope.querySelectorAll("[aria-label]").forEach((el) => {
      const label = el.getAttribute("aria-label") || "";
      if (OVERLAY_PROTECTED_LABEL_RE.test(label)) addRegion(el, "control");
    });

    // Header rows in real feeds are often plain divs containing an avatar,
    // username text and a three-dot menu button. Locate compact header-like
    // containers around avatars and menu buttons without capturing the article
    // body or the media shell itself.
    const tryPromoteHeaderRow = (el) => {
      let node = el.parentElement;
      let best = null;
      for (let depth = 0; node && node !== scope && depth < 4; depth++, node = node.parentElement) {
        if (node.contains(video)) break;
        let nr;
        try { nr = node.getBoundingClientRect(); } catch { break; }
        if (!nr || nr.width <= 0 || nr.height <= 0) continue;
        if (!isProtectedRegionVisible(node)) continue;
        let overlap = 0;
        try {
          overlap = typeof OverlayGeometry !== "undefined" && OverlayGeometry && OverlayGeometry.overlapArea
            ? OverlayGeometry.overlapArea(nr, videoRect)
            : Math.max(0, Math.min(nr.right, videoRect.right) - Math.max(nr.left, videoRect.left)) *
              Math.max(0, Math.min(nr.bottom, videoRect.bottom) - Math.max(nr.top, videoRect.top));
        } catch {}
        const overlapsVideo = overlap > 0.5;
        const aboveVideo = nr.bottom <= videoRect.top + 8 && nr.bottom >= videoRect.top - 160;
        // Header rows are normally compact, but an overlaid header/gradient can
        // cover a large part of the video; still protect it as long as it is a
        // plain sibling container (does not contain the video itself).
        const maxHeaderHeight = Math.max(120, videoRect.height * 0.35);
        const tallOverlayHeader = overlapsVideo && nr.height <= Math.max(videoRect.height, 320);
        if (nr.height > maxHeaderHeight && !tallOverlayHeader) break;
        if (overlapsVideo || aboveVideo) best = node;
      }
      if (best) addHeaderContainer(best);
    };

    scope.querySelectorAll("img").forEach((img) => {
      if (img.closest && img.closest("mc-video-overlay")) return;
      if (!isProtectedRegionVisible(img)) return;
      let r;
      try { r = img.getBoundingClientRect(); } catch { return; }
      if (!r || r.width <= 0 || r.height <= 0) return;
      const avatarLike = r.width <= 96 && r.height <= 96 && Math.abs(r.width - r.height) <= 28;
      if (!avatarLike) return;
      addRegion(img, "avatar");
      tryPromoteHeaderRow(img);
    });

    scope.querySelectorAll("button, [role='button'], [aria-label]").forEach((el) => {
      const label = el.getAttribute && (el.getAttribute("aria-label") || "");
      if (!label || !/more|option|menu/i.test(label)) return;
      tryPromoteHeaderRow(el);
    });
  } catch {}

  return out;
}

function getProtectedNativeRegions(video, options) {
  if (!video || !video.isConnected) return [];
  const force = Boolean(options && options.fresh);
  let currentRect = null;
  try { currentRect = video.getBoundingClientRect(); } catch {}
  if (!force && overlayProtectedCache.video === video && !overlayProtectedCache.dirty && overlayProtectedCache.videoRect && currentRect) {
    const prev = overlayProtectedCache.videoRect;
    const dx = currentRect.left - prev.left;
    const dy = currentRect.top - prev.top;
    const dw = currentRect.width - prev.width;
    const dh = currentRect.height - prev.height;
    if (Math.abs(dw) <= 0.5 && Math.abs(dh) <= 0.5) {
      // Pure translation (scroll/layout shift): move cached viewport rects with
      // the video instead of rescanning and recalculating placement.
      if (Math.abs(dx) > 0.1 || Math.abs(dy) > 0.1) {
        for (const region of overlayProtectedCache.regions) {
          if (!region || !region.rect) continue;
          const r = region.rect;
          region.rect = { left: r.left + dx, top: r.top + dy, right: r.right + dx, bottom: r.bottom + dy, width: r.width, height: r.height };
        }
        overlayProtectedCache.videoRect = { left: currentRect.left, top: currentRect.top, right: currentRect.right, bottom: currentRect.bottom, width: currentRect.width, height: currentRect.height };
      }
      return overlayProtectedCache.regions;
    }
    overlayProtectedCache.dirty = true;
  }
  const regions = collectProtectedNativeRegions(video);
  let cachedRect = null;
  try {
    const r = video.getBoundingClientRect();
    cachedRect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  } catch {}
  overlayProtectedCache = { video, regions, videoRect: cachedRect, dirty: false };
  return regions;
}

function isElementProtectedNativeControl(topEl, video) {
  if (!topEl || !video) return false;
  const regions = getProtectedNativeRegions(video);
  for (const region of regions) {
    if (!region || !region.el) continue;
    if (region.el === topEl) return true;
    try {
      if (region.el.contains && region.el.contains(topEl)) return true;
    } catch {}
  }
  return false;
}

function isPointProtectedByNativeControl(x, y, video) {
  if (!video || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  const regions = getProtectedNativeRegions(video);
  for (const region of regions) {
    if (!region || !region.rect) continue;
    const r = region.rect;
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
  }
  return false;
}

function disconnectOverlayScopeObserver() {
  if (overlayScopeObserver) {
    try { overlayScopeObserver.disconnect(); } catch {}
  }
  overlayObservedScope = null;
}

function ensureOverlayScopeObserver(video) {
  const scope = findOverlayPostScope(video);
  if (!scope) {
    disconnectOverlayScopeObserver();
    return;
  }
  if (overlayScopeObserver && overlayObservedScope === scope) return;
  disconnectOverlayScopeObserver();
  if (!overlayScopeObserver) {
    overlayScopeObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const target = m.target;
        if (target === videoOverlayEl) continue;
        if (target && target.nodeType === 1 && target.closest && target.closest("mc-video-overlay")) continue;
        invalidateOverlayProtectedCache();
        return;
      }
    });
  }
  try {
    overlayScopeObserver.observe(scope, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "aria-hidden", "disabled"]
    });
    overlayObservedScope = scope;
  } catch {}
}

function getOverlayToolbarSizes(toolbar) {
  if (overlayToolbarSizes) return overlayToolbarSizes;
  const wasVertical = toolbar.classList.contains("mc-vertical");
  toolbar.classList.remove("mc-vertical");
  const hr = toolbar.getBoundingClientRect();
  const horizontal = {
    width: hr.width || toolbar.offsetWidth || 0,
    height: hr.height || toolbar.offsetHeight || 0
  };
  toolbar.classList.add("mc-vertical");
  const vr = toolbar.getBoundingClientRect();
  const vertical = {
    width: vr.width || toolbar.offsetWidth || 0,
    height: vr.height || toolbar.offsetHeight || 0
  };
  toolbar.classList.toggle("mc-vertical", wasVertical);
  overlayToolbarSizes = { horizontal, vertical };
  return overlayToolbarSizes;
}

function positionOverlayToolbar(video, videoRect) {
  if (!videoOverlayToolbar || !video || !videoRect) return;
  const toolbar = videoOverlayToolbar;
  const sizes = getOverlayToolbarSizes(toolbar);
  const regions = getProtectedNativeRegions(video);
  const obstacles = regions.map((r) => r.rect).filter(Boolean);
  const isIgHomeFeed = isInstagramHomeFeedToolbarContext(video);
  const preferredAnchor = isIgHomeFeed ? IG_HOME_FEED_TOOLBAR_PREFERRED_ANCHOR : "top-right";
  const margin = isIgHomeFeed ? IG_HOME_FEED_TOOLBAR_INSET : 8;
  const half = (v) => Math.round(v * 2) / 2;
  const roundedW = half(videoRect.width);
  const roundedH = half(videoRect.height);
  const relObstacles = obstacles.map((r) => ({
    l: half(r.left - videoRect.left),
    t: half(r.top - videoRect.top),
    r: half(r.right - videoRect.left),
    b: half(r.bottom - videoRect.top)
  })).filter((r) => r.r > 0 && r.b > 0 && r.l < roundedW && r.t < roundedH)
    .sort((a, b) => (a.l - b.l) || (a.t - b.t) || (a.r - b.r) || (a.b - b.b));
  const signature = [
    `${preferredAnchor}:${margin}`,
    `${roundedW}x${roundedH}`,
    `${half(sizes.horizontal.width)}x${half(sizes.horizontal.height)}`,
    `${half(sizes.vertical.width)}x${half(sizes.vertical.height)}`,
    relObstacles.map((r) => `${r.l},${r.t},${r.r},${r.b}`).join(";")
  ].join("|");
  if (signature === overlayPlacementSignature) return;
  overlayPlacementSignature = signature;

  const placement = OverlayGeometry && typeof OverlayGeometry.placeOverlayToolbar === "function"
    ? OverlayGeometry.placeOverlayToolbar({
        videoRect: { left: videoRect.left, top: videoRect.top, width: videoRect.width, height: videoRect.height },
        toolbarSize: sizes.horizontal,
        verticalToolbarSize: sizes.vertical,
        obstacles,
        margin,
        preferredAnchor,
        previous: overlayLastPlacement
      })
    : null;

  if (!placement) {
    const applied = overlayAppliedPlacementState;
    if (applied && !applied.vertical && !applied.unplaced && applied.left === 8 && applied.top === 8) return;
    toolbar.classList.remove("mc-vertical");
    toolbar.classList.remove("mc-unplaced");
    toolbar.style.setProperty("left", "8px", "important");
    toolbar.style.setProperty("top", "8px", "important");
    overlayAppliedPlacementState = { vertical: false, unplaced: false, left: 8, top: 8 };
    return;
  }
  if (!placement.overlapsProtected) overlayLastPlacement = placement;
  const vertical = placement.orientation === "vertical";
  const unplaced = Boolean(placement.overlapsProtected);
  const left = placement.left;
  const top = placement.top;
  const applied = overlayAppliedPlacementState;
  if (applied && applied.vertical === vertical && applied.unplaced === unplaced &&
      Math.abs(applied.left - left) < 0.01 && Math.abs(applied.top - top) < 0.01) {
    return;
  }
  toolbar.classList.toggle("mc-vertical", vertical);
  // If every candidate position would cover a protected native header/control,
  // hide the toolbar rather than placing interactive surfaces over native UI.
  toolbar.classList.toggle("mc-unplaced", unplaced);
  toolbar.style.setProperty("left", `${left}px`, "important");
  toolbar.style.setProperty("top", `${top}px`, "important");
  toolbar.style.setProperty("right", "auto", "important");
  toolbar.style.setProperty("bottom", "auto", "important");
  overlayAppliedPlacementState = { vertical, unplaced, left, top };
}

function updateVideoOverlayPosition() {
  if (!videoOverlayEl || !activeVideoEl || !activeVideoEl.isConnected) return false;
  const host = getOverlayHostForVideo(activeVideoEl);
  if (!host) return false;
  if (videoOverlayEl.parentElement !== host) {
    // Feed virtualization/recycling can move the video to a new parent while
    // both nodes stay connected; keep the overlay structurally attached.
    host.appendChild(videoOverlayEl);
    invalidateOverlayPlacementState();
    invalidateOverlayProtectedCache();
    ensureOverlayScopeObserver(activeVideoEl);
  }
  const vRect = activeVideoEl.getBoundingClientRect();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const shouldShow = OverlayGeometry
    ? OverlayGeometry.shouldShowOverlay(vRect, viewport)
    : Boolean(vRect && vRect.width >= 80 && vRect.height >= 60);
  if (!shouldShow) return false;

  const offsetParent = videoOverlayEl.offsetParent || document.documentElement;
  if (!offsetParent || !offsetParent.getBoundingClientRect) return false;
  const opRect = offsetParent.getBoundingClientRect();

  const pos = OverlayGeometry
    ? OverlayGeometry.computeLocalPosition({
        videoRect: vRect,
        offsetRect: opRect,
        clientLeft: offsetParent.clientLeft || 0,
        clientTop: offsetParent.clientTop || 0,
        scrollLeft: offsetParent.scrollLeft || 0,
        scrollTop: offsetParent.scrollTop || 0
      })
    : {
        left: vRect.left - opRect.left + (offsetParent.scrollLeft || 0),
        top: vRect.top - opRect.top + (offsetParent.scrollTop || 0),
        width: vRect.width,
        height: vRect.height
      };

  if (!pos) return false;
  const appliedGeom = overlayAppliedHostGeometry;
  if (!appliedGeom ||
      Math.abs(appliedGeom.left - pos.left) > 0.01 ||
      Math.abs(appliedGeom.top - pos.top) > 0.01 ||
      Math.abs(appliedGeom.width - pos.width) > 0.01 ||
      Math.abs(appliedGeom.height - pos.height) > 0.01) {
    setOverlayStyle(videoOverlayEl, "left", `${pos.left}px`);
    setOverlayStyle(videoOverlayEl, "top", `${pos.top}px`);
    setOverlayStyle(videoOverlayEl, "width", `${pos.width}px`);
    setOverlayStyle(videoOverlayEl, "height", `${pos.height}px`);
    overlayAppliedHostGeometry = { left: pos.left, top: pos.top, width: pos.width, height: pos.height };
  }
  positionOverlayToolbar(activeVideoEl, vRect);
  return true;
}

function stopOverlayLoop() {
  if (overlayRafId != null) {
    cancelAnimationFrame(overlayRafId);
    overlayRafId = null;
  }
}

function startOverlayLoop() {
  if (overlayRafId != null) return;
  const tick = () => {
    overlayRafId = null;
    if (!overlayVisible) return;
    if (!activeVideoEl || !activeVideoEl.isConnected) {
      removeVideoOverlay();
      return;
    }
    const host = getOverlayHostForVideo(activeVideoEl);
    if (!host) { removeVideoOverlay(); return; }
    if (!videoOverlayEl || !videoOverlayEl.isConnected) {
      const overlay = ensureVideoOverlay();
      if (!overlay) { removeVideoOverlay(); return; }
      if (overlay.parentElement !== host) host.appendChild(overlay);
      invalidateOverlayPlacementState();
      invalidateOverlayProtectedCache();
      ensureOverlayScopeObserver(activeVideoEl);
      setOverlayStyle(overlay, "visibility", "visible");
      setOverlayStyle(overlay, "opacity", "1");
    }
    if (!updateVideoOverlayPosition()) {
      hideVideoOverlay(true);
      return;
    }
    overlayRafId = requestAnimationFrame(tick);
  };
  overlayRafId = requestAnimationFrame(tick);
}

function showVideoOverlayFor(video) {
  if (!video || video.tagName !== "VIDEO" || !video.isConnected) return;
  const host = getOverlayHostForVideo(video);
  if (!host) return;
  invalidateOverlayPlacementState();
  invalidateOverlayProtectedCache();
  const overlay = ensureVideoOverlay();
  if (!overlay) return;
  if (overlay.parentElement !== host) {
    host.appendChild(overlay);
  }
  activeVideoEl = video;
  overlayTargetVideo = video;
  overlayVisible = true;
  ensureOverlayScopeObserver(video);
  if (!updateVideoOverlayPosition()) {
    hideVideoOverlay(true);
    return;
  }
  setOverlayStyle(overlay, "visibility", "visible");
  setOverlayStyle(overlay, "opacity", "1");
  startOverlayLoop();
}

function hideVideoOverlay(clearActive = true) {
  clearOverlayHover();
  overlayVisible = false;
  stopOverlayLoop();
  disconnectOverlayScopeObserver();
  if (videoOverlayEl) {
    setOverlayStyle(videoOverlayEl, "visibility", "hidden");
    setOverlayStyle(videoOverlayEl, "opacity", "0");
  }
  if (clearActive) activeVideoEl = null;
  overlayAppliedHostGeometry = null;
  overlayAppliedPlacementState = null;
}

function removeVideoOverlay() {
  hideVideoOverlay(true);
  if (videoOverlayEl && videoOverlayEl.parentNode) {
    videoOverlayEl.parentNode.removeChild(videoOverlayEl);
  }
  videoOverlayEl = null;
  videoOverlayShadow = null;
  videoOverlayButtons = null;
  videoOverlayToolbar = null;
  overlayTargetVideo = null;
  invalidateOverlayPlacementState();
  invalidateOverlayProtectedCache();
}

function scheduleHideVideoBtn() {
  clearTimeout(videoHideTimer);
  videoHideTimer = setTimeout(() => {
    hideVideoOverlay(true);
  }, 120);
}

function getOverlayActionAtPoint(x, y) {
  if (!overlayVisible || !videoOverlayButtons || !videoOverlayEl || !videoOverlayEl.isConnected) return null;
  if (!overlayTargetVideo || !overlayTargetVideo.isConnected) return null;
  if (videoOverlayToolbar && videoOverlayToolbar.classList.contains("mc-unplaced")) return null;
  const actions = ["collect", "download"];
  for (const action of actions) {
    const btn = videoOverlayButtons[action];
    if (!btn) continue;
    const rect = btn.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      return { action, btn, rect };
    }
  }
  return null;
}

function isFixedOrStickyPageChrome(el, video) {
  let node = el;
  for (let i = 0; node && node !== document.body && node !== document.documentElement && i < 24; i++, node = node.parentElement) {
    try {
      const pos = window.getComputedStyle(node).position;
      if (pos === "fixed" || pos === "sticky") {
        // A fixed/sticky container that contains the selected video is the
        // media viewer itself (common on dedicated Reel/modal pages), not page
        // chrome occluding the media. Only reject fixed chrome that is outside
        // the media's own subtree.
        if (!(video && node.contains(video))) return true;
      }
    } catch {}
  }
  return false;
}

function findLowestCommonAncestor(a, b) {
  if (!a || !b) return null;
  const ancestors = new Set();
  let n = a;
  while (n) { ancestors.add(n); n = n.parentElement; }
  n = b;
  while (n) {
    if (ancestors.has(n)) return n;
    n = n.parentElement;
  }
  return null;
}

// Facebook-style cards often render a transparent full-surface link/button layer
// above the <video> (and sometimes above our local overlay host). It is visible
// through that layer but receives the pointer hit. Allow the overlay button to
// handle clicks when the occluder is a local, non-fixed media-layer element in
// the same local media container, while keeping fixed/sticky page chrome (headers,
// navbars, modals) in front of the overlay.
function isLocalMediaOccluder(topEl, video, buttonRect) {
  if (!topEl || !video) return false;
  if (topEl === videoOverlayEl || topEl === video) return true;
  if (topEl === document.body || topEl === document.documentElement) return false;
  if (isFixedOrStickyPageChrome(topEl, video)) return false;
  try {
    const modal = topEl.closest && topEl.closest('dialog,[role="dialog"],[aria-modal="true"]');
    if (modal && !modal.contains(video)) return false;
  } catch {}
  const lca = findLowestCommonAncestor(topEl, video);
  if (!lca || lca === document) return false;

  // The occluder must belong to the video's local media neighborhood, not a
  // distant page/feed-level wrapper (unless it directly wraps the video).
  if (!topEl.contains(video)) {
    let depth = 0;
    let n = video;
    while (n && n !== lca && depth < 32) { n = n.parentElement; depth++; }
    if (n !== lca) return false;
  }

  try {
    const vRect = video.getBoundingClientRect();
    const tRect = topEl.getBoundingClientRect();
    const ow = Math.max(0, Math.min(vRect.right, tRect.right) - Math.max(vRect.left, tRect.left));
    const oh = Math.max(0, Math.min(vRect.bottom, tRect.bottom) - Math.max(vRect.top, tRect.top));
    const area = Math.max(1, vRect.width * vRect.height);
    const coverage = (ow * oh) / area;
    const buttonInside = buttonRect &&
      buttonRect.left >= tRect.left - 1 && buttonRect.right <= tRect.right + 1 &&
      buttonRect.top >= tRect.top - 1 && buttonRect.bottom <= tRect.bottom + 1;
    // A full-surface click layer (e.g. Instagram/Facebook card link) over the video.
    if (coverage >= 0.5 && buttonInside) return true;
    // Some sites place a transparent layer exactly over the video controls only.
    if (coverage >= 0.9) return true;
  } catch {}
  return false;
}

function resolveOverlayActionAtPoint(x, y) {
  const hit = getOverlayActionAtPoint(x, y);
  if (!hit) return null;
  const video = overlayTargetVideo;
  if (!video || !video.isConnected) return null;
  // Never expose or accept an overlay action over a protected native header
  // control (avatar, username, three-dot menu, native action buttons).
  if (isPointProtectedByNativeControl(x, y, video)) return null;
  let stack = [];
  try { stack = document.elementsFromPoint ? document.elementsFromPoint(x, y) : []; } catch {}
  const top = stack[0] || null;
  if (top && isElementProtectedNativeControl(top, video)) return null;
  if (!top || top === videoOverlayEl) return hit;
  if (top === video) return hit;
  if (!isLocalMediaOccluder(top, video, hit.rect)) return null;
  return hit;
}

// Hover state is resolved geometrically because a transparent site layer can
// sit above our low-z-index local overlay, preventing CSS :hover from matching.
function clearOverlayHover() {
  if (!videoOverlayButtons) return;
  for (const action of ["collect", "download"]) {
    const btn = videoOverlayButtons[action];
    if (btn) btn.classList.remove("is-hover");
  }
}

function updateOverlayHoverAtPoint(x, y) {
  if (!overlayVisible || !videoOverlayButtons) {
    clearOverlayHover();
    return;
  }
  const hit = resolveOverlayActionAtPoint(x, y);
  for (const action of ["collect", "download"]) {
    const btn = videoOverlayButtons[action];
    if (btn) btn.classList.toggle("is-hover", Boolean(hit && hit.action === action));
  }
}

function isOverlayPointerEvent(e) {
  if (!e || e.button == null || e.button !== 0) return false;
  if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return false;
  return Boolean(resolveOverlayActionAtPoint(e.clientX, e.clientY));
}

// Capture-phase handling ensures action clicks still work when a site (e.g.
// Facebook homepage cards) has a transparent overlay/link above our local host
// or stops pointer events before they bubble to the button.
function onOverlayPointerCapture(e) {
  if (!isOverlayPointerEvent(e)) return;
  e.stopPropagation();
  // Also prevent later window-level site listeners from cancelling the click.
  if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
}

function onOverlayClickCapture(e) {
  if (!isOverlayPointerEvent(e)) return;
  const hit = resolveOverlayActionAtPoint(e.clientX, e.clientY);
  if (!hit) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  clearTimeout(videoHideTimer);
  handleVideoOverlayAction(hit.action, e);
}

window.addEventListener("pointerdown", onOverlayPointerCapture, true);
window.addEventListener("mousedown", onOverlayPointerCapture, true);
window.addEventListener("pointerup", onOverlayPointerCapture, true);
window.addEventListener("mouseup", onOverlayPointerCapture, true);
window.addEventListener("click", onOverlayClickCapture, true);

function handleVideoOverlayAction(mode, e) {
  if (e && typeof e.preventDefault === "function") e.preventDefault();
  if (e && typeof e.stopPropagation === "function") e.stopPropagation();
  if (overlayActionBusy) return;

  // Bind the action to the video this overlay host belongs to, not to whatever
  // video happens to be under the last pointer position or first in the DOM.
  let video = overlayTargetVideo && overlayTargetVideo.isConnected ? overlayTargetVideo : null;
  if (!video && activeVideoEl && activeVideoEl.isConnected) video = activeVideoEl;
  if (!video) {
    const collector = getIdentityCollector();
    const atPointer = collector ? collector.getVideoAtLastPointer() : null;
    if (atPointer && (!overlayTargetVideo || atPointer === overlayTargetVideo)) video = atPointer;
  }
  if (!video || video.tagName !== "VIDEO") {
    showIdentityStatus("Selected video element is no longer available — hover the video and try again.", true);
    return;
  }

  const token = ++overlayActionToken;
  overlayActionBusy = true;
  clearTimeout(overlayResetTimer);
  resetOverlayButtons(true);

  const activeBtn = mode === "download"
    ? (videoOverlayButtons && videoOverlayButtons.download)
    : (videoOverlayButtons && videoOverlayButtons.collect);
  const otherBtn = mode === "download"
    ? (videoOverlayButtons && videoOverlayButtons.collect)
    : (videoOverlayButtons && videoOverlayButtons.download);

  if (activeBtn) {
    activeBtn.innerHTML = `${ICON_SPINNER}<span>${mode === "download" ? "Preparing…" : "Collecting…"}</span>`;
    invalidateOverlayToolbarSizes();
  }

  const showFailure = (result) => {
    const msg = (result && result.reason) || "Could not reliably identify this video";
    showIdentityStatus(msg, true);
    if (videoOverlayButtons) {
      videoOverlayButtons.collect.title = msg;
      videoOverlayButtons.download.title = msg;
    }
    setOverlayButtonFeedback(activeBtn, `${ICON_ALERT}<span>Failed</span>`, "is-error", 2200, token);
  };

  resolveAndCollectVideo(video, { autoDownload: mode === "download" }).then((result) => {
    if (token !== overlayActionToken) return;
    overlayActionBusy = false;
    setOverlayButtonsDisabled(false);

    if (result && result.success) {
      const r = result.resolution || {};
      const src = result.payload && result.payload.sourcePath ? result.payload.sourcePath : "";

      if (mode === "collect") {
        if (result.duplicate) {
          showIdentityStatus("This video is already in the gallery.", false);
        } else if (src === "sniffer") {
          showIdentityStatus("Collected via network candidate match — verify in gallery.", false);
        }
        if (videoOverlayButtons) {
          videoOverlayButtons.collect.title = result.duplicate
            ? "Already in gallery"
            : `Collected [${r.confidence || "resolved"}] score ${r.score != null ? r.score : "-"}${src ? " · " + src : ""}`;
        }
        setOverlayButtonFeedback(
          activeBtn,
          `${ICON_CHECK}<span>${result.duplicate ? "Saved" : "Collected"}</span>`,
          "is-success",
          2000,
          token
        );
        if (otherBtn) resetSingleOverlayButton(otherBtn);
        return;
      }

      const download = result.download || null;
      if (download && download.started === false) {
        if (download.reason === "already_downloading") {
          showIdentityStatus("This video is already downloading.", false);
          setOverlayButtonFeedback(activeBtn, `${ICON_SPINNER}<span>Downloading…</span>`, "is-started", 2200, token);
        } else if (download.reason === "already_downloaded") {
          showIdentityStatus("This video is already downloaded.", false);
          setOverlayButtonFeedback(activeBtn, `${ICON_CHECK}<span>Downloaded</span>`, "is-downloaded", 2200, token);
        } else {
          showIdentityStatus("Download could not be started.", true);
          setOverlayButtonFeedback(activeBtn, `${ICON_ALERT}<span>Failed</span>`, "is-error", 2200, token);
        }
        return;
      }

      if (result.duplicate) {
        showIdentityStatus("Download started for the video already in your gallery.", false);
      } else if (src === "sniffer") {
        showIdentityStatus("Collected via network candidate match — download started, verify in gallery.", false);
      } else {
        showIdentityStatus("Download started — status updates after the browser confirms it.", false);
      }
      if (videoOverlayButtons) {
        videoOverlayButtons.download.title = `Downloading [${r.confidence || "resolved"}] score ${r.score != null ? r.score : "-"}${src ? " · " + src : ""}`;
      }
      setOverlayButtonFeedback(activeBtn, `${ICON_SPINNER}<span>Downloading…</span>`, "is-started", 2600, token);
      if (otherBtn) {
        resetSingleOverlayButton(otherBtn);
        setOverlayButtonFeedback(otherBtn, `${ICON_CHECK}<span>Collected</span>`, "is-success", 2000, token);
      }
    } else {
      showFailure(result);
    }
  }).catch((err) => {
    console.error("[Media Collector] Video identity resolution failed:", err);
    if (token !== overlayActionToken) return;
    overlayActionBusy = false;
    setOverlayButtonsDisabled(false);
    showFailure({ reason: "Video identity resolution failed" });
  });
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
    if (m.removedNodes && m.removedNodes.length) {
      for (const node of m.removedNodes) {
        // Moving the overlay between video containers also produces a removal
        // mutation for the old parent; only clean up when the node is actually
        // disconnected from the document.
        const activeDisconnected = activeVideoEl && !activeVideoEl.isConnected &&
          (node === activeVideoEl || (node.nodeType === 1 && typeof node.contains === "function" && node.contains(activeVideoEl)));
        const overlayDisconnected = videoOverlayEl && !videoOverlayEl.isConnected &&
          (node === videoOverlayEl || (node.nodeType === 1 && typeof node.contains === "function" && node.contains(videoOverlayEl)));
        if (activeDisconnected || overlayDisconnected) {
          removeVideoOverlay();
          break;
        }
      }
    }
    for (const node of m.addedNodes) {
      if (node.nodeType !== 1) continue;
      if (node.tagName === "VIDEO") bindVideoElement(node);
      else if (node.querySelectorAll) scanForVideos(node);
    }
  }
});

if (document.documentElement) {
  videoObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src", "poster"]
  });
} else {
  document.addEventListener("DOMContentLoaded", () => {
    if (document.documentElement) {
      videoObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src", "poster"]
      });
    }
    scanForVideos();
  }, { once: true });
}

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
  updateOverlayHoverAtPoint(e.clientX, e.clientY);

  // Keep overlay visible while the cursor is over the active video or its local overlay.
  if (activeVideoEl && overlayVisible) {
    const vRect = activeVideoEl.getBoundingClientRect();
    const oRect = videoOverlayEl && videoOverlayEl.isConnected
      ? videoOverlayEl.getBoundingClientRect()
      : null;
    if (isPointInRect(e.clientX, e.clientY, vRect) ||
        (oRect && isPointInRect(e.clientX, e.clientY, oRect))) {
      clearTimeout(videoHideTimer);
      if (activeVideoEl.isConnected) updateVideoOverlayPosition();
      return;
    }
  }

  const video = findVideoAtPoint(e);
  if (!video) {
    hideVideoOverlay(true);
    return;
  }

  if (activeVideoEl === video && overlayVisible) return;

  if (extractVideoData(video)) {
    delete video.dataset.mcUseDetected;
    showVideoOverlayFor(video);
    return;
  }

  // Supported platforms: always offer actions even before the sniffer sees a media request,
  // because identity is resolved from the post/extractor first (sniffer is last resort).
  if (detectPlatformFromHost(location.hostname)) {
    video.dataset.mcUseDetected = "1";
    showVideoOverlayFor(video);
    return;
  }

  // Blob / MSE video on other sites: show overlay if background has ANY detected item for this tab
  if (checkingDetectedFor === video) return;
  checkingDetectedFor = video;
  chrome.runtime.sendMessage({ action: "hasDetectedMedia" }, (res) => {
    checkingDetectedFor = null;
    if (chrome.runtime.lastError || !res || res.count === 0) return;
    if (!video.isConnected) return;
    video.dataset.mcUseDetected = "1";
    showVideoOverlayFor(video);
  });
}, true);

document.addEventListener("mouseleave", () => {
  clearOverlayHover();
  if (overlayVisible) scheduleHideVideoBtn();
});

window.addEventListener("scroll", () => {
  if (overlayVisible && activeVideoEl) {
    clearOverlayHover();
    if (!updateVideoOverlayPosition()) hideVideoOverlay(true);
  }
}, true);

window.addEventListener("resize", () => {
  if (overlayVisible && activeVideoEl) {
    invalidateOverlayProtectedCache();
    clearOverlayHover();
    if (!updateVideoOverlayPosition()) hideVideoOverlay(true);
  }
});

window.addEventListener("pagehide", () => {
  removeVideoOverlay();
});
