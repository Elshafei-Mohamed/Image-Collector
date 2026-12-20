let galleryTabId = null;
let collectedImages = [];

// استرجاع الصور المحفوظة عند بداية التشغيل
chrome.storage.local.get(['collectedImages'], (result) => {
  if (result.collectedImages) {
    collectedImages = result.collectedImages;
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

  if (message.action === 'addImage') {
    collectedImages.push({
      id: Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      url: message.url,
      source: message.source || 'unknown',
      timestamp: Date.now()
    });

    chrome.storage.local.set({ collectedImages });

    if (galleryTabId !== null) {
      chrome.tabs.get(galleryTabId, (tab) => {
        if (chrome.runtime.lastError || !tab) {
          openGalleryTab();
        } else {
          chrome.tabs.sendMessage(galleryTabId, { action: 'updateGallery' });
        }
      });
    } else {
      openGalleryTab();
    }
  }

  if (message.action === 'getImages') {
    sendResponse({ images: collectedImages });
    return true;
  }

  if (message.action === 'deleteImage') {
    collectedImages = collectedImages.filter(img => img.id !== message.id);
    chrome.storage.local.set({ collectedImages });
    sendResponse({ success: true });
    return true;
  }

  if (message.action === 'clearImages') {
    collectedImages = [];
    chrome.storage.local.set({ collectedImages: [] });
    sendResponse({ success: true });
    return true;
  }

  return true;
});

function openGalleryTab() {
  chrome.tabs.create({
    url: chrome.runtime.getURL('gallery.html'),
    active: false
  }, (tab) => {
    galleryTabId = tab.id;
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === galleryTabId) {
    galleryTabId = null;
  }
});