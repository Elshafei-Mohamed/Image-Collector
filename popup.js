const mediaListEl = document.getElementById('mediaList');
const toolbarEl = document.getElementById('toolbar');
const countTextEl = document.getElementById('countText');
const btnCollectAll = document.getElementById('btnCollectAll');
const btnOpenGallery = document.getElementById('btnOpenGallery');
const debugSummaryEl = document.getElementById('debugSummary');
const debugListEl = document.getElementById('debugList');

let detectedItems = [];
let debugRequests = [];
let scoreDebug = [];
let permsOk = null;

function renderDebug() {
  const permLabel = permsOk === null ? '...' : (permsOk ? 'yes' : 'no');
  debugSummaryEl.textContent = `Detected: ${detectedItems.length} · Media reqs: ${debugRequests.length} · Perms: ${permLabel}`;
  debugListEl.innerHTML = '';
  if (scoreDebug.length > 0) {
    scoreDebug.forEach((s) => {
      const row = document.createElement('div');
      row.className = 'debug-row';
      const flags = [s.onScreen ? 'ON-SCREEN' : '', s.isAd ? 'AD' : ''].filter(Boolean).join(' ');
      row.textContent = `SCORE id:${s.assetId} = ${s.score} [${s.reason}] (${s.variants}v) ${flags}`.trim();
      debugListEl.appendChild(row);
    });
  }
  if (debugRequests.length === 0) {
    debugListEl.innerHTML += '<div class="debug-row">No media-like requests seen on this tab yet.</div>';
    return;
  }
  debugRequests.forEach((req) => {
    const row = document.createElement('div');
    row.className = 'debug-row';
    const efgStr = req.efg?.vencode_tag ? ` | efg:${req.efg.vencode_tag}` : '';
    const durStr = Number.isFinite(req.duration) ? ` | dur:${req.duration.toFixed(1)}s` : '';
    const assetStr = req.assetId ? ` | id:${req.assetId}` : '';
    const adStr = req.isAd ? ' | AD' : '';
    row.textContent = `[${req.track || req.type}] ${req.contentType} — ${req.hostPath}${efgStr}${durStr}${assetStr}${adStr}`;
    debugListEl.appendChild(row);
  });
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(0.1, bytes / 1024).toFixed(1)} KB`;
}

function getBadgeLabel(item) {
  if (item.type === 'hls' || item.streamType === 'hls') return 'HLS';
  if (item.streamType === 'dash') return 'DASH';
  if (item.streamType === 'separate') return 'MP4+M4A';
  try {
    const ext = new URL(item.url).pathname.split('.').pop().toUpperCase();
    if (['MP4', 'WEBM', 'MOV'].includes(ext)) return ext;
  } catch {}
  return 'VIDEO';
}

function render() {
  if (detectedItems.length === 0) {
    toolbarEl.classList.remove('visible');
    mediaListEl.innerHTML = `
      <div class="empty">
        <div class="empty-title">No videos detected on this tab</div>
        <div class="empty-sub">Play the video on the page first, then reopen this popup.</div>
      </div>
    `;
    return;
  }

  toolbarEl.classList.add('visible');
  countTextEl.textContent = `${detectedItems.length} detected`;
  mediaListEl.innerHTML = '';

  detectedItems.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'item';
    const badge = getBadgeLabel(item);
    const size = formatBytes(item.contentLength);

    const trackNote = item.status || (item.hasAudio === false
      ? 'no audio (video only)'
      : (item.hasAudio
        ? 'video+audio ready'
        : 'waiting: play a few seconds'));
    const identityNote = item.identitySource ? ` · ${item.identitySource}` : '';
    const sourceNote = item.sourcePath ? `${item.sourcePath}${identityNote} · ` : '';
    const onScreenBadge = item.onScreen ? `<span class="badge onscreen">on screen</span>` : '';
    const adBadge = item.isAd ? `<span class="badge ad">ad</span>` : '';
    const inactiveBadge = item.isActive === false ? `<span class="badge inactive">inactive</span>` : '';
    const durText = Number.isFinite(item.duration) && item.duration > 0
      ? `<span class="item-size">${Math.floor(item.duration / 60)}:${String(Math.floor(item.duration % 60)).padStart(2, '0')}</span>`
      : '';
    const hasMulti = Array.isArray(item.variants) && item.variants.length > 1;
    const qualityControl = hasMulti
      ? `<select class="item-quality-select"></select>`
      : (item.quality ? `<span class="item-size">${item.quality}</span>` : '');

    row.innerHTML = `
      <div class="item-icon">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
      </div>
      <div class="item-info">
        <div class="item-top">
          <span class="badge ${item.type === 'hls' ? 'hls' : ''}">${badge}</span>
          ${onScreenBadge}${adBadge}${inactiveBadge}
          ${qualityControl}
          ${durText}
          ${size ? `<span class="item-size">${size}</span>` : ''}
        </div>
        <div class="item-host" title="${item.source || ''}">${sourceNote}${trackNote} · ${item.source || 'video'}</div>
      </div>
      <button type="button" class="btn-collect">Collect</button>
    `;

    let selectedItem = item;
    if (hasMulti) {
      const sel = row.querySelector('.item-quality-select');
      item.variants.forEach((v) => {
        const opt = document.createElement('option');
        opt.value = v.url;
        opt.textContent = v.label || 'Source';
        if (v.url === item.url) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener('change', () => {
        const chosen = item.variants.find((v) => v.url === sel.value);
        selectedItem = { ...item, url: sel.value, quality: chosen?.label || item.quality };
      });
    }

    const btn = row.querySelector('.btn-collect');
    btn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ action: 'collectDetectedMedia', item: selectedItem }, (res) => {
        if (res && res.success) {
          btn.textContent = res.duplicate ? 'Saved' : 'Collected';
          btn.classList.add('done');
        }
      });
    });

    mediaListEl.appendChild(row);
  });
}

btnCollectAll.addEventListener('click', () => {
  if (detectedItems.length === 0) return;
  chrome.runtime.sendMessage({ action: 'collectDetectedMedia', items: detectedItems }, (res) => {
    if (res && res.success) {
      btnCollectAll.textContent = 'Collected';
      document.querySelectorAll('.btn-collect').forEach((b) => {
        b.textContent = 'Saved';
        b.classList.add('done');
      });
    }
  });
});

btnOpenGallery.addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'openGallery' });
  window.close();
});

chrome.permissions?.contains({ permissions: ['webRequest'], origins: ['<all_urls>'] }, (granted) => {
  permsOk = !!granted;
  renderDebug();
});

chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  const activeTab = tabs && tabs[0];
  if (!activeTab) {
    render();
    renderDebug();
    return;
  }
  const loadFromBackground = (fingerprint) => {
    chrome.runtime.sendMessage({ action: 'getDetectedMedia', tabId: activeTab.id, fingerprint }, (res) => {
      detectedItems = (res && Array.isArray(res.items)) ? res.items : [];
      debugRequests = (res && Array.isArray(res.debugRequests)) ? res.debugRequests : [];
      scoreDebug = (res && Array.isArray(res.scoreDebug)) ? res.scoreDebug : [];
      render();
      renderDebug();
    });
  };

  // Query active tab's on-screen <video> fingerprint first so scoring runs accurately
  chrome.tabs.sendMessage(activeTab.id, { action: 'getOnScreenVideoFingerprint' }, (fpRes) => {
    const fp = (!chrome.runtime.lastError && fpRes) ? fpRes.fingerprint : null;
    loadFromBackground(fp);
  });
});
