// ============================================
// Media Collector — Centralized Chrome download service
// Single place that builds chrome.downloads.download options so every
// extension-initiated download (images, videos, fallbacks, ZIPs, retries)
// consistently uses:
//   - relative filename under Media Collector/{Images,Videos,Archives}/
//   - saveAs: false
//   - conflictAction: "uniquify"
// ============================================
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./download-paths.js'));
  } else {
    root.MediaCollectorDownloadService = factory(root.MediaCollectorDownloadPaths);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (DownloadPaths) {
  'use strict';

  const ALLOWED_PREFIX = /^Media Collector\/(Images|Videos|Archives)\/[^/]+$/;
  const CONFLICT_ACTION = (DownloadPaths && DownloadPaths.CONFLICT_ACTION) || 'uniquify';

  function validateRelativePath(relativePath) {
    if (!relativePath || typeof relativePath !== 'string') {
      throw new Error('Download target is missing a relative filename');
    }
    if (relativePath.startsWith('/') || relativePath.includes('..') || relativePath.includes('\\')) {
      throw new Error('Unsafe download relative path: ' + relativePath);
    }
    if (!ALLOWED_PREFIX.test(relativePath)) {
      throw new Error('Download path must be inside Media Collector/{Images,Videos,Archives}/: ' + relativePath);
    }
    return relativePath;
  }

  function buildChromeDownloadOptions(url, target) {
    if (!url) throw new Error('Download URL is missing');
    const relativePath = validateRelativePath(target && (target.relativePath || target.filename));
    return {
      url,
      filename: relativePath,
      conflictAction: (target && target.conflictAction) || CONFLICT_ACTION,
      saveAs: false
    };
  }

  // Diagnostics must never contain cookies or raw signed media URLs.
  function redactUrlForDiagnostics(rawUrl) {
    const raw = String(rawUrl || '');
    if (!raw) return '(missing)';
    if (/^blob:/i.test(raw)) return 'blob:[redacted]';
    if (/^data:/i.test(raw)) return 'data:[redacted]';
    try {
      const u = new URL(raw);
      return `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}/[redacted]`;
    } catch {
      return '[redacted]';
    }
  }

  function sanitizeOptionsForDiagnostics(options) {
    return {
      filename: options.filename,
      conflictAction: options.conflictAction,
      saveAs: options.saveAs,
      url: redactUrlForDiagnostics(options.url)
    };
  }

  function startDownloadDetailed(chromeApi, url, target, meta = {}) {
    return new Promise((resolve) => {
      const baseDiagnostic = {
        at: Date.now(),
        downloadType: String(meta.downloadType || (target && target.category) || 'download'),
        itemId: meta.itemId || null,
        itemIds: Array.isArray(meta.itemIds) ? meta.itemIds.slice() : null,
        platform: meta.platform || null,
        intendedFilename: target && (target.relativePath || target.filename) || null,
        intendedCategory: target && target.category || null,
        intendedFolder: target && target.folder || null,
        requestedOptions: null,
        returnedDownloadId: null,
        downloadState: 'not_started',
        error: null
      };
      let options;
      try {
        options = buildChromeDownloadOptions(url, target);
      } catch (err) {
        baseDiagnostic.downloadState = 'failed_before_dispatch';
        baseDiagnostic.error = String(err && err.message ? err.message : err);
        resolve({ id: null, options: null, diagnostic: baseDiagnostic, error: baseDiagnostic.error });
        return;
      }
      baseDiagnostic.requestedOptions = sanitizeOptionsForDiagnostics(options);
      try {
        chromeApi.downloads.download(options, (id) => {
          const err = chromeApi.runtime && chromeApi.runtime.lastError;
          if (err || !id) {
            baseDiagnostic.downloadState = 'dispatch_failed';
            baseDiagnostic.error = (err && err.message) ? String(err.message) : 'no_download_id_returned';
            resolve({ id: null, options: sanitizeOptionsForDiagnostics(options), diagnostic: baseDiagnostic, error: baseDiagnostic.error });
            return;
          }
          baseDiagnostic.returnedDownloadId = id;
          baseDiagnostic.downloadState = 'dispatched';
          resolve({ id, options: sanitizeOptionsForDiagnostics(options), diagnostic: baseDiagnostic, error: null });
        });
      } catch (err) {
        baseDiagnostic.downloadState = 'dispatch_exception';
        baseDiagnostic.error = String(err && err.message ? err.message : err);
        resolve({ id: null, options: sanitizeOptionsForDiagnostics(options), diagnostic: baseDiagnostic, error: baseDiagnostic.error });
      }
    });
  }

  function startDownload(chromeApi, url, target, meta = {}) {
    return startDownloadDetailed(chromeApi, url, target, meta).then((result) => result.id || null);
  }

  return {
    buildChromeDownloadOptions,
    startDownload,
    startDownloadDetailed,
    validateRelativePath,
    redactUrlForDiagnostics,
    sanitizeOptionsForDiagnostics
  };
});
