let images = [];
let selectedIds = new Set();

const ICONS = {
  check: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
  close: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  download: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`
};

// ---- Toast ----
function showToast(msg) {
  const toast = document.getElementById('toast');
  document.getElementById('toastMsg').textContent = msg;
  toast.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => toast.classList.remove('show'), 3200);
}

// ---- Load ----
function loadImages() {
  chrome.runtime.sendMessage({ action: 'getImages' }, (res) => {
    if (res && res.images) { images = res.images; render(); }
  });
}

// ---- Render ----
function render() {
  const container = document.getElementById('galleryContainer');
  const metaBar   = document.getElementById('metaBar');

  if (images.length === 0) {
    container.innerHTML = `
      <div class="empty-viewport">
        <div class="empty-glyph">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
            <circle cx="8.5" cy="8.5" r="1.5"/>
            <polyline points="21 15 16 10 5 21"/>
          </svg>
        </div>
        <div class="empty-title">مساحة العمل فارغة</div>
        <div class="empty-sub">اسحب أي صورة لتسجيلها هنا</div>
      </div>`;
    metaBar.innerHTML = '';
    updateSelUI();
    return;
  }

  metaBar.innerHTML = `
    <span class="meta-counter">TOTAL: ${images.length} ASSETS</span>
    <span>يتم التصدير كملف ZIP واحد منظم حسب المصدر</span>
  `;

  const grid = document.createElement('div');
  grid.className = 'gallery-grid';

  images.forEach((img) => {
    const isSel = selectedIds.has(img.id);
    const card  = document.createElement('div');
    card.className = 'image-card' + (isSel ? ' selected' : '');

    card.innerHTML = `
      <div class="card-top-controls">
        <div class="action-btn-circle action-checkbox ${isSel ? 'checked' : ''}">${isSel ? ICONS.check : ''}</div>
        <div class="action-btn-circle btn-trash" data-id="${img.id}">${ICONS.close}</div>
      </div>
      <div class="card-viewport">
        <img src="${img.url}" loading="lazy" onerror="this.style.opacity='0.15'">
      </div>
      <div class="card-footer-panel">
        <span class="card-source-domain" title="${img.source}">${img.source}</span>
        <button class="btn-download-icon" title="تحميل مباشر">${ICONS.download}</button>
      </div>
    `;

    card.querySelector('.btn-trash').addEventListener('click', (e) => {
      e.stopPropagation();
      deleteImage(img.id);
    });

    card.querySelector('.action-checkbox').addEventListener('click', () => toggleSelect(img.id));
    card.querySelector('.card-viewport').addEventListener('click', () => toggleSelect(img.id));

    card.querySelector('.btn-download-icon').addEventListener('click', (e) => {
      e.stopPropagation();
      downloadSingleImage(img);
    });

    grid.appendChild(card);
  });

  container.innerHTML = '';
  container.appendChild(grid);
  updateSelUI();
}

// ---- Select ----
function toggleSelect(id) {
  selectedIds.has(id) ? selectedIds.delete(id) : selectedIds.add(id);
  render();
}

function updateSelUI() {
  const btnSel  = document.getElementById('btnSel');
  const txtEl   = document.getElementById('btnToggleAllText');
  document.getElementById('selCount').textContent = selectedIds.size;
  btnSel.style.display = selectedIds.size > 0 ? 'inline-flex' : 'none';
  txtEl.textContent = (images.length > 0 && selectedIds.size === images.length)
    ? 'إلغاء التحديد'
    : 'تحديد الكل';
}

// ---- Delete ----
function deleteImage(id) {
  chrome.runtime.sendMessage({ action: 'deleteImage', id: id }, () => {
    images = images.filter(img => img.id !== id);
    selectedIds.delete(id);
    render();
  });
}

// ---- Helpers ----
function getExtension(url) {
  if (url.startsWith('data:image/png'))  return 'png';
  if (url.startsWith('data:image/webp')) return 'webp';
  if (url.startsWith('data:image/gif'))  return 'gif';
  try {
    const m = url.split('?')[0].split('#')[0].match(/\.(jpg|jpeg|png|webp|gif|svg|avif)$/i);
    if (m) return m[1].toLowerCase();
  } catch (e) {}
  return 'jpg';
}

function cleanDomain(source) {
  return (source || 'source')
    .replace(/^www\./i, '')
    .replace(/[\\/:*?"<>|.]/g, '_')
    .trim();
}

function getBatchName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `ImageCollector_${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
}

// ---- Fetch image as Blob ----
async function fetchBlob(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('fetch failed');
    return await r.blob();
  } catch {
    return null;
  }
}

// ---- ZIP Export ----
async function buildAndDownloadZip(targetImages) {
  if (!window.JSZip) {
    showToast('JSZip غير موجودة، تأكد من تحميل jszip.min.js');
    return;
  }

  if (targetImages.length === 0) return;

  // صورة واحدة → تنزيل مباشر بدون ZIP
  if (targetImages.length === 1) {
    downloadSingleImage(targetImages[0]);
    return;
  }

  showToast(`جاري تجميع ${targetImages.length} صورة داخل ZIP...`);

  const zip      = new JSZip();
  const folder   = zip.folder(getBatchName());
  const counters = {};

  const fetches = targetImages.map(async (img) => {
    const domain  = cleanDomain(img.source);
    const ext     = getExtension(img.url);

    if (!counters[domain]) counters[domain] = 0;
    counters[domain]++;
    const idx  = String(counters[domain]).padStart(2, '0');
    const name = `${domain}_${idx}_ImageCollector.${ext}`;

    const blob = await fetchBlob(img.url);
    if (blob) {
      folder.file(name, blob);
    }
  });

  await Promise.all(fetches);

  const zipBlob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  }, (meta) => {
    if (meta.percent < 100) {
      showToast(`ضغط الملفات... ${Math.round(meta.percent)}%`);
    }
  });

  const url = URL.createObjectURL(zipBlob);
  const a   = document.createElement('a');
  a.href     = url;
  a.download = `${getBatchName()}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);

  showToast(`تم تصدير ${targetImages.length} صورة بنجاح`);
}

// ---- Single Download (Chrome API) ----
function downloadSingleImage(img) {
  const domain = cleanDomain(img.source);
  const ext    = getExtension(img.url);
  const name   = `ImageCollector/Single/${domain}_${Date.now()}_ImageCollector.${ext}`;

  chrome.downloads.download({ url: img.url, filename: name, saveAs: false },
    (id) => { if (!id) showToast('تعذّر التحميل المباشر'); }
  );
  showToast('جاري استخراج الملف...');
}

// ---- Button Events ----
document.getElementById('btnAll').addEventListener('click', () => {
  buildAndDownloadZip(images);
});

document.getElementById('btnSel').addEventListener('click', () => {
  buildAndDownloadZip(images.filter(img => selectedIds.has(img.id)));
});

document.getElementById('btnToggleAll').addEventListener('click', () => {
  if (selectedIds.size === images.length) selectedIds.clear();
  else selectedIds = new Set(images.map(img => img.id));
  render();
});

document.getElementById('btnClear').addEventListener('click', () => {
  if (confirm('تفريغ مساحة العمل بالكامل؟')) {
    chrome.runtime.sendMessage({ action: 'clearImages' }, () => {
      images = [];
      selectedIds.clear();
      render();
    });
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'updateGallery') loadImages();
});

loadImages();