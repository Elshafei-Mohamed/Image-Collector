// ============================================
// Media Collector — Download directory layout & safe filename helpers
// All extension-initiated downloads are placed under Downloads/Media Collector/.
// Chrome's Downloads API accepts a path relative to the browser's download
// directory (it cannot override a user's configured default location).
// ============================================
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MediaCollectorDownloadPaths = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ROOT_FOLDER = 'Media Collector';
  const SUBFOLDERS = Object.freeze({
    image: 'Images',
    video: 'Videos',
    archive: 'Archives'
  });
  const CONFLICT_ACTION = 'uniquify';
  const MAX_PART_LENGTH = 80;
  const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

  function sanitizeFilenamePart(value, fallback = 'media') {
    let s = String(value == null ? '' : value);
    // Remove control characters and characters invalid on Windows/macOS/Linux.
    s = s.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ');
    // Collapse whitespace and convert to safe separators.
    s = s.replace(/\s+/g, ' ').trim();
    s = s.replace(/\.{2,}/g, '.');
    s = s.replace(/^\.+/, '').replace(/[. ]+$/g, '');
    s = s.replace(/[ ]+/g, '_');
    if (!s) s = fallback;
    if (WINDOWS_RESERVED.test(s)) s = '_' + s;
    if (s.length > MAX_PART_LENGTH) {
      s = s.slice(0, MAX_PART_LENGTH).replace(/[. _]+$/g, '') || fallback;
    }
    return s;
  }

  function sanitizeExtension(ext, fallback = 'bin') {
    const clean = String(ext == null ? '' : ext).replace(/^\./, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return clean || fallback;
  }

  function formatStamp(now) {
    const d = now instanceof Date ? now : new Date(Number.isFinite(now) ? now : Date.now());
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  function getHostLabel(item) {
    const raw = (item && (item.source || item.pageUrl)) || '';
    if (!raw) return '';
    try {
      const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      const host = new URL(candidate).hostname.replace(/^www\./i, '');
      return host || raw;
    } catch {
      return raw;
    }
  }

  function getExtensionFromUrl(url, fallback) {
    try {
      const s = String(url || '').split('#')[0].split('?')[0];
      const m = s.match(/\.([a-z0-9]{2,5})$/i);
      if (m) return m[1].toLowerCase();
    } catch {}
    return fallback;
  }

  function buildMediaFilename(item, opts = {}) {
    const isVideo = opts.kind === 'video' || (item && item.type === 'video');
    const fallbackExt = isVideo ? 'mp4' : 'jpg';
    const ext = sanitizeExtension(opts.ext || getExtensionFromUrl(item && (item.videoUrl || item.url), fallbackExt), fallbackExt);
    const sourceLabel = sanitizeFilenamePart(
      (item && (item.platform || getHostLabel(item))) || 'media',
      isVideo ? 'video' : 'image'
    );
    const parts = [sourceLabel];
    if (item && item.quality) parts.push(sanitizeFilenamePart(item.quality, ''));
    const title = item && (item.title || item.caption);
    if (title) parts.push(sanitizeFilenamePart(String(title).slice(0, 40), ''));
    const stamp = formatStamp(opts.now);
    parts.push(stamp);
    if (item && item.id) {
      const idTail = String(item.id).replace(/[^a-zA-Z0-9]/g, '').slice(-4);
      if (idTail) parts.push(idTail);
    }
    const base = parts.filter(Boolean).map((p) => sanitizeFilenamePart(p, '')).filter(Boolean).join('_');
    return `${base}.${ext}`;
  }

  function buildZipFilename(opts = {}) {
    const prefix = sanitizeFilenamePart(opts.prefix || 'MediaCollector', 'MediaCollector');
    const d = opts.now instanceof Date ? opts.now : new Date(Number.isFinite(opts.now) ? opts.now : Date.now());
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
    return `${prefix}_${stamp}.zip`;
  }

  function getSubfolder(category) {
    return SUBFOLDERS[category] || SUBFOLDERS.image;
  }

  function buildRelativeDownloadPath(category, filename) {
    const sub = getSubfolder(category);
    const safeName = sanitizeFilenamePart(filename, category === 'archive' ? 'archive.zip' : 'media');
    // Preserve the extension dot if sanitization succeeded; sanitizeFilenamePart allows dots.
    return `${ROOT_FOLDER}/${sub}/${safeName}`;
  }

  function buildDownloadTarget(item, opts = {}) {
    const kind = opts.kind || (item && item.type === 'video' ? 'video' : 'image');
    const category = opts.category || (kind === 'video' ? 'video' : (kind === 'image' ? 'image' : 'archive'));
    if (category === 'archive') {
      const filename = opts.filename || buildZipFilename({ now: opts.now, prefix: opts.prefix });
      return {
        category: 'archive',
        folder: `${ROOT_FOLDER}/${SUBFOLDERS.archive}`,
        filename,
        relativePath: buildRelativeDownloadPath('archive', filename),
        conflictAction: CONFLICT_ACTION,
        saveAs: false
      };
    }
    const filename = opts.filename || buildMediaFilename(item, { kind, ext: opts.ext, now: opts.now });
    return {
      category,
      folder: `${ROOT_FOLDER}/${SUBFOLDERS[category]}`,
      filename,
      relativePath: buildRelativeDownloadPath(category, filename),
      conflictAction: CONFLICT_ACTION,
      saveAs: false
    };
  }

  return {
    ROOT_FOLDER,
    SUBFOLDERS,
    CONFLICT_ACTION,
    sanitizeFilenamePart,
    sanitizeExtension,
    formatStamp,
    getExtensionFromUrl,
    buildMediaFilename,
    buildZipFilename,
    buildRelativeDownloadPath,
    buildDownloadTarget
  };
});
