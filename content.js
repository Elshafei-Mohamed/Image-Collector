let dropContainer = null;
let isDragging = false;
let draggedImageUrl = null;

// ============================================
// ENGINE: استخراج أعلى جودة متاحة للصورة
// ============================================
function findImageUrl(element) {
  if (!element) return null;

  // 1. لو العنصر نفسه IMG
  if (element.tagName === "IMG") {
    return extractBestFromImg(element);
  }

  // 2. لو في IMG جوّاه
  const imgInside = element.querySelector("img");
  if (imgInside) {
    return extractBestFromImg(imgInside);
  }

  // 3. لو هو نفسه جوه IMG
  const parentImg = element.closest("img");
  if (parentImg) {
    return extractBestFromImg(parentImg);
  }

  return null;
}

function extractBestFromImg(img) {
  const candidates = [];

  // ---- أولاً: data attributes (الأعلى أولوية لأنها غالباً الأصلية) ----
  const dataAttrs = [
    "data-src",
    "data-original",
    "data-full",
    "data-full-src",
    "data-large",
    "data-large-file",
    "data-orig-file",
    "data-hi-res",
    "data-zoom-src",
    "data-lazy-src",
    "data-url",
    "data-image",
    "data-raw-src",
  ];

  for (const attr of dataAttrs) {
    const val = img.getAttribute(attr);
    if (val && isValidImageUrl(val)) {
      candidates.push({ url: cleanUrl(val), score: 100 });
      break; // أول data attr صالح كافي
    }
  }

  // ---- ثانياً: srcset (بنختار أكبر عرض متاح) ----
  const srcset = img.getAttribute("srcset") || img.getAttribute("data-srcset");
  if (srcset) {
    const best = parseSrcset(srcset);
    if (best) candidates.push({ url: cleanUrl(best), score: 90 });
  }

  // ---- ثالثاً: picture > source[srcset] ----
  const picture = img.closest("picture");
  if (picture) {
    const sources = picture.querySelectorAll("source");
    for (const source of sources) {
      const ss = source.getAttribute("srcset");
      if (ss) {
        const best = parseSrcset(ss);
        if (best) {
          candidates.push({ url: cleanUrl(best), score: 85 });
          break;
        }
      }
    }
  }

  // ---- رابعاً: currentSrc (ما اختاره المتصفح فعلياً) ----
  if (img.currentSrc && isValidImageUrl(img.currentSrc)) {
    candidates.push({ url: cleanUrl(img.currentSrc), score: 60 });
  }

  // ---- خامساً: src العادي (الأقل أولوية) ----
  if (img.src && isValidImageUrl(img.src)) {
    candidates.push({ url: cleanUrl(img.src), score: 40 });
  }

  if (candidates.length === 0) return null;

  // رجّع أعلى score
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].url;
}

// اختيار أكبر صورة من الـ srcset
function parseSrcset(srcset) {
  if (!srcset) return null;

  try {
    const entries = srcset
      .split(",")
      .map((entry) => {
        const parts = entry.trim().split(/\s+/);
        const url = parts[0];
        const desc = parts[1] || "";

        let width = 0;
        if (desc.endsWith("w")) {
          width = parseInt(desc) || 0;
        } else if (desc.endsWith("x")) {
          // pixel density: نضرب في 1000 عشان نقارنه مع الـ width
          width = parseFloat(desc) * 1000;
        }

        return { url, width };
      })
      .filter((e) => e.url && isValidImageUrl(e.url));

    if (entries.length === 0) return null;

    // رجّع الأكبر
    entries.sort((a, b) => b.width - a.width);
    return entries[0].url;
  } catch {
    return null;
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
      chrome.runtime.sendMessage({
        action: "addImage",
        url: imageUrl,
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
}

function hideDropContainer() {
  if (dropContainer) {
    dropContainer.classList.remove("visible");
    dropContainer.classList.remove("drag-active");
  }
}

document.addEventListener(
  "dragstart",
  (e) => {
    const imgUrl = findImageUrl(e.target);
    if (imgUrl) {
      isDragging = true;
      draggedImageUrl = imgUrl;
      showDropContainer();
    }
  },
  true,
);

document.addEventListener(
  "dragend",
  () => {
    isDragging = false;
    draggedImageUrl = null;
    setTimeout(hideDropContainer, 200);
  },
  true,
);
