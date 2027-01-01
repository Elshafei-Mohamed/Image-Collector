// ============================================
// Media Collector — Local overlay geometry helpers
// Keeps video action overlays structurally attached to the media's local
// container (not a viewport-fixed body portal with a global max z-index).
// ============================================
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MediaCollectorOverlayGeometry = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Intentionally modest local stacking value; overlays must participate in the
  // page's own stacking context so fixed/sticky headers can cover them.
  const LOCAL_Z_INDEX = 3;
  const MIN_VIDEO_WIDTH = 80;
  const MIN_VIDEO_HEIGHT = 60;

  // Overlay is mounted as a sibling inside the video's own parent element.
  // No website wrapper is created and the native <video> is never modified.
  function chooseOverlayHost(video) {
    if (!video || video.tagName !== 'VIDEO') return null;
    const parent = video.parentElement;
    if (!parent) return null;
    return parent;
  }

  function normalizeRect(rect) {
    if (!rect) return null;
    const left = Number(rect.left);
    const top = Number(rect.top);
    const width = Number.isFinite(Number(rect.width))
      ? Number(rect.width)
      : Number(rect.right) - left;
    const height = Number.isFinite(Number(rect.height))
      ? Number(rect.height)
      : Number(rect.bottom) - top;
    if (![left, top, width, height].every(Number.isFinite)) return null;
    return {
      left,
      top,
      right: Number.isFinite(Number(rect.right)) ? Number(rect.right) : left + width,
      bottom: Number.isFinite(Number(rect.bottom)) ? Number(rect.bottom) : top + height,
      width,
      height
    };
  }

  // Converts the viewport-relative video rect into absolute coordinates local to
  // the overlay's offsetParent (the nearest positioned ancestor once mounted).
  function computeLocalPosition(params) {
    const videoRect = normalizeRect(params && params.videoRect);
    const offsetRect = normalizeRect(params && params.offsetRect);
    if (!videoRect || !offsetRect) return null;
    const clientLeft = Number(params.clientLeft) || 0;
    const clientTop = Number(params.clientTop) || 0;
    const scrollLeft = Number(params.scrollLeft) || 0;
    const scrollTop = Number(params.scrollTop) || 0;
    return {
      left: Math.round((videoRect.left - offsetRect.left - clientLeft + scrollLeft) * 100) / 100,
      top: Math.round((videoRect.top - offsetRect.top - clientTop + scrollTop) * 100) / 100,
      width: Math.round(videoRect.width * 100) / 100,
      height: Math.round(videoRect.height * 100) / 100
    };
  }

  function shouldShowOverlay(videoRect, viewport) {
    const rect = normalizeRect(videoRect);
    if (!rect) return false;
    if (rect.width < MIN_VIDEO_WIDTH || rect.height < MIN_VIDEO_HEIGHT) return false;
    if (!viewport) return true;
    const vw = Number(viewport.width);
    const vh = Number(viewport.height);
    if (!Number.isFinite(vw) || !Number.isFinite(vh)) return true;
    // Hide when completely outside the viewport.
    if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh) return false;
    return true;
  }

  function rectFromValue(value) {
    if (!value) return null;
    const rect = normalizeRect(value);
    if (!rect) return null;
    if (rect.width <= 0 || rect.height <= 0) return null;
    return rect;
  }

  function overlapArea(a, b) {
    const ra = normalizeRect(a);
    const rb = normalizeRect(b);
    if (!ra || !rb) return 0;
    const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
    const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
    return w > 0 && h > 0 ? w * h : 0;
  }

  function pointInRect(x, y, rect) {
    const r = normalizeRect(rect);
    if (!r) return false;
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }

  function normalizeSize(size) {
    if (!size) return null;
    const width = Number(size.width);
    const height = Number(size.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    return { width, height };
  }

  function normalizedClampRange(total, size, margin) {
    if (total - size < 0) return { min: (total - size) / 2, max: (total - size) / 2 };
    if (total - 2 * margin >= size) return { min: margin, max: total - margin - size };
    return { min: 0, max: total - size };
  }

  function candidateNameForRect(rect, W, H, margin) {
    const rightGap = W - margin - (rect.left + rect.width);
    const leftGap = rect.left - margin;
    const horizontal = Math.abs(rightGap) <= Math.abs(leftGap) ? 'right' : 'left';
    const bottomGap = H - margin - (rect.top + rect.height);
    const topGap = rect.top - margin;
    const vertical = Math.abs(topGap) <= Math.abs(bottomGap) ? 'top' : 'bottom';
    return `${vertical}-${horizontal}`;
  }

  function placementScore(result, orientationPenalty, preferredAnchor) {
    const { videoWidth, videoHeight, margin } = result;
    const leftGap = result.left - margin;
    const rightGap = videoWidth - margin - (result.left + result.width);
    const topGap = result.top - margin;
    const bottomGap = videoHeight - margin - (result.top + result.height);
    const horizontalGap = preferredAnchor === 'bottom-left' ? leftGap : rightGap;
    const verticalGap = preferredAnchor === 'bottom-left' ? bottomGap : topGap;
    // Prefer the requested consistent anchor; pushed positions stay as close to
    // it as possible instead of jumping to opposite corners/middle.
    const anchorDistance = Math.max(0, horizontalGap) + Math.max(0, verticalGap) +
      Math.max(0, -horizontalGap) * 2 + Math.max(0, -verticalGap) * 2;
    return (result.fits ? 0 : 1000000000) +
      (result.overlapsProtected ? 100000000 : 0) +
      result.overlapArea * 4 +
      anchorDistance +
      orientationPenalty;
  }

  function evaluatePlacementRect(params) {
    const { left, top, width, height, W, H, margin, obstacles } = params;
    const rect = {
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height
    };
    let overlap = 0;
    for (const ob of obstacles) overlap += overlapArea(rect, ob);
    const fits = width <= W + 0.5 && height <= H + 0.5 &&
      left >= -0.5 && top >= -0.5 &&
      left + width <= W + 0.5 && top + height <= H + 0.5;
    return {
      left,
      top,
      width,
      height,
      overlapArea: overlap,
      overlapsProtected: overlap > 0.5,
      fits,
      videoWidth: W,
      videoHeight: H,
      margin
    };
  }

  function reanchorPrevious(prev, orientations, W, H, margin, obstacles, preferredAnchor) {
    if (!prev || !Number.isFinite(Number(prev.left)) || !Number.isFinite(Number(prev.top))) return null;
    if (prev.overlapsProtected) return null;
    if ((prev.preferredAnchor || 'top-right') !== preferredAnchor) return null;
    const orientation = prev.orientation === 'vertical' ? 'vertical' : 'horizontal';
    const entry = orientations.find((o) => o.orientation === orientation);
    if (!entry) return null;
    const tw = entry.size.width;
    const th = entry.size.height;
    const oldW = Number(prev.videoWidth);
    const oldH = Number(prev.videoHeight);
    const oldLeft = Number(prev.left);
    const oldTop = Number(prev.top);
    const oldWidth = Number.isFinite(Number(prev.width)) ? Number(prev.width) : tw;
    const oldHeight = Number.isFinite(Number(prev.height)) ? Number(prev.height) : th;
    const candidate = prev.candidate || candidateNameForRect({ left: oldLeft, top: oldTop, width: oldWidth, height: oldHeight }, Number.isFinite(oldW) ? oldW : W, Number.isFinite(oldH) ? oldH : H, margin);
    const rightAnchored = /right$/.test(candidate);
    const bottomAnchored = /^bottom-/.test(candidate) || /bottom$/.test(candidate);
    const xRange = normalizedClampRange(W, tw, margin);
    const yRange = normalizedClampRange(H, th, margin);
    let left = oldLeft;
    let top = oldTop;
    if (Number.isFinite(oldW) && Math.abs(oldW - W) > 0.5) {
      const oldRightGap = oldW - oldLeft - oldWidth;
      const oldLeftGap = oldLeft;
      left = rightAnchored ? W - oldRightGap - tw : oldLeftGap;
    } else if (Math.abs(oldWidth - tw) > 0.01 && rightAnchored) {
      left = oldLeft - (tw - oldWidth);
    }
    if (Number.isFinite(oldH) && Math.abs(oldH - H) > 0.5) {
      const oldBottomGap = oldH - oldTop - oldHeight;
      const oldTopGap = oldTop;
      top = bottomAnchored ? H - oldBottomGap - th : oldTopGap;
    } else if (Math.abs(oldHeight - th) > 0.01 && bottomAnchored) {
      top = oldTop - (th - oldHeight);
    }
    const clampedLeft = Math.min(Math.max(left, xRange.min), xRange.max);
    const clampedTop = Math.min(Math.max(top, yRange.min), yRange.max);
    const result = evaluatePlacementRect({
      left: Math.round(clampedLeft * 100) / 100,
      top: Math.round(clampedTop * 100) / 100,
      width: tw,
      height: th,
      W, H, margin, obstacles
    });
    if (!result.fits || result.overlapsProtected) return null;
    return {
      ...result,
      orientation: entry.orientation,
      candidate,
      preferredAnchor
    };
  }

  // Chooses a safe toolbar position inside the video rectangle that avoids
  // protected native controls (header/avatar/username/menu/action buttons).
  // Deterministic geometry: defaults to a consistent top-right anchor and uses
  // actual video/obstacle edges to stay clear with minimal displacement. Callers
  // may request preferredAnchor: 'bottom-left' (Instagram Home Feed only). A
  // previous safe placement is preserved (sticky) so transient feed controls do
  // not make the toolbar jump around. Returns coordinates local to the video.
  function placeOverlayToolbar(options) {
    const opts = options || {};
    const videoRect = rectFromValue(opts.videoRect);
    if (!videoRect) return null;
    const margin = Number.isFinite(Number(opts.margin)) ? Math.max(0, Number(opts.margin)) : 8;
    const preferredAnchor = opts.preferredAnchor === 'bottom-left' ? 'bottom-left' : 'top-right';
    const W = videoRect.width;
    const H = videoRect.height;
    const obstacles = (Array.isArray(opts.obstacles) ? opts.obstacles : [])
      .map(rectFromValue)
      .filter(Boolean)
      .map((r) => ({
        left: r.left - videoRect.left,
        top: r.top - videoRect.top,
        right: r.right - videoRect.left,
        bottom: r.bottom - videoRect.top,
        width: r.width,
        height: r.height
      }))
      .filter((r) => r.right > 0 && r.bottom > 0 && r.left < W && r.top < H);

    const orientations = [];
    const horizontal = normalizeSize(opts.toolbarSize);
    const vertical = normalizeSize(opts.verticalToolbarSize);
    if (horizontal) orientations.push({ orientation: 'horizontal', size: horizontal, penalty: 0 });
    if (vertical && (!horizontal || vertical.width !== horizontal.width || vertical.height !== horizontal.height)) {
      orientations.push({ orientation: 'vertical', size: vertical, penalty: 0.5 });
    }
    if (!orientations.length) return null;

    const previous = reanchorPrevious(opts.previous, orientations, W, H, margin, obstacles, preferredAnchor);
    if (previous) return previous;

    let best = null;
    for (const entry of orientations) {
      const tw = entry.size.width;
      const th = entry.size.height;
      const xRange = normalizedClampRange(W, tw, margin);
      const yRange = normalizedClampRange(H, th, margin);
      const clampX = (x) => Math.min(Math.max(x, xRange.min), xRange.max);
      const clampY = (y) => Math.min(Math.max(y, yRange.min), yRange.max);
      const xSet = new Set([xRange.max, xRange.min, (W - tw) / 2]);
      const ySet = new Set([yRange.min, yRange.max, (H - th) / 2]);
      for (const ob of obstacles) {
        xSet.add(clampX(ob.left - tw - margin));
        xSet.add(clampX(ob.right + margin));
        ySet.add(clampY(ob.top - th - margin));
        ySet.add(clampY(ob.bottom + margin));
      }
      const xs = [...xSet].map((v) => Math.round(v * 100) / 100).sort((a, b) => a - b);
      const ys = [...ySet].map((v) => Math.round(v * 100) / 100).sort((a, b) => a - b);
      for (const x of xs) {
        for (const y of ys) {
          const result = evaluatePlacementRect({ left: x, top: y, width: tw, height: th, W, H, margin, obstacles });
          const scored = {
            ...result,
            orientation: entry.orientation,
            candidate: candidateNameForRect(result, W, H, margin),
            preferredAnchor
          };
          const score = placementScore(scored, entry.penalty, preferredAnchor);
          if (!best || score < best._score - 0.001) best = { ...scored, _score: score };
        }
      }
    }
    if (!best) return null;
    const { _score, ...clean } = best;
    return clean;
  }

  return {
    LOCAL_Z_INDEX,
    MIN_VIDEO_WIDTH,
    MIN_VIDEO_HEIGHT,
    chooseOverlayHost,
    normalizeRect,
    computeLocalPosition,
    shouldShowOverlay,
    overlapArea,
    pointInRect,
    placeOverlayToolbar
  };
});
