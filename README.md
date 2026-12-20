# Image Collector

A Chrome extension for collecting images from web pages by dragging and dropping them into a floating drop area. Review the collected images in a dedicated gallery, select or remove items, and download images individually or as a single ZIP archive.

**Developer:** Elshafei Mohamed — Software Developer  
**Website:** <!--citation:1-->

> This repository contains a locally installable Manifest V3 extension. Downloading the repository from GitHub does not install it automatically; follow the installation instructions below.

## Features

- Displays a floating drop area while an image is being dragged.
- Collects images from different websites in one gallery.
- Lets you select or deselect images individually or select the entire collection.
- Removes individual images from the collection.
- Downloads one image directly.
- Packages multiple images into one ZIP archive.
- Names exported files using the source website’s domain.
- Saves the collected image list locally in the browser.
- Uses a dark interface, SVG icons, and animated interactions.

## How It Works

1. `content.js` detects when an image is dragged on a web page.
2. `style.css` styles the floating drop area shown during the drag.
3. When the image is dropped into the area, `content.js` sends its URL and the current page’s hostname to `background.js`.
4. `background.js` stores the image information in `chrome.storage.local` and requests that the gallery tab be opened or updated.
5. `gallery.html` and `gallery.js` display the collected images and provide selection, removal, and download controls.
6. For multiple images, `gallery.js` uses JSZip to create a ZIP archive.

## Screenshots / لقطات الشاشة

### 1. Drag-and-Drop Capture / التقاط الصور بالسحب والإفلات

<p align="center">
  <img src="image-1.png" alt="Drag-and-Drop Capture - Image Collector" width="800">
</p>

**English:** This screenshot shows the floating, translucent drop area that appears while dragging an image. Drop the image inside it to add it to the collection.

**العربية:** توضح الصورة مساحة الإسقاط العائمة والشفافة التي تظهر أثناء سحب الصورة. أفلت الصورة بداخلها لإضافتها إلى المجموعة.

### 2. Gallery Workspace / معرض الصور

<p align="center">
  <img src="image-2.png" alt="Gallery Workspace - Image Collector" width="800">
</p>

**English:** This screenshot shows the gallery page displaying the collected images. You can preview, select, or remove images, download one image individually, or export multiple images as a single ZIP archive.

**العربية:** توضح الصورة صفحة المعرض التي تعرض الصور المجمعة, تظهر مباشرة بعد عمل Drag & Drop لاي صوة. يمكنك معاينة الصور أو تحديدها أو إزالتها، وتنزيل صورة منفردة أو تصدير عدة صور في ملف ZIP واحد.

```text
Web page
   |
   +-- content.js + style.css
   |      Detect the drag and display the drop area
   |
   v
background.js
   |
   +-- chrome.storage.local
   |      Store collected image records
   |
   v
gallery.html + gallery.js
          Display, select, remove, and export images
```

## Project Structure

```text
Image-Collector/
├── manifest.json
├── background.js
├── content.js
├── style.css
├── gallery.html
├── gallery.js
├── jszip.min.js
├── icon16.png
├── icon48.png
├── icon128.png
└── README.md
```

| File                                      | Purpose                                                       |
| ----------------------------------------- | ------------------------------------------------------------- |
| `manifest.json`                           | Defines the extension, permissions, scripts, and icons.       |
| `content.js`                              | Detects dragged images and sends them to the extension.       |
| `style.css`                               | Styles the floating drag-and-drop interface.                  |
| `background.js`                           | Manages stored image records and the gallery tab.             |
| `gallery.html`                            | Provides the gallery page structure and interface.            |
| `gallery.js`                              | Renders images and handles selection, removal, and downloads. |
| `jszip.min.js`                            | Local JSZip dependency required for multi-image ZIP exports.  |
| `icon16.png`, `icon48.png`, `icon128.png` | Extension icons referenced by the manifest.                   |

Keep these files together in the same project folder. The ZIP export requires `jszip.min.js` to be present beside `gallery.html`.

## Download, Installation, and Verification / تحميل الإضافة وتثبيتها والتحقق من عملها

### English

1. On the GitHub repository page, select **Code → Download ZIP**.
2. Extract the downloaded ZIP file. Alternatively, clone the repository using Git.
3. Check that the extracted project folder contains `manifest.json`, `jszip.min.js`, and the icon files referenced in the manifest.
4. Open the extensions page:
   - Chrome: `chrome://extensions`
   - Microsoft Edge: `edge://extensions`
5. Turn on **Developer mode**.
6. Select **Load unpacked** and choose the extracted project folder — the folder containing `manifest.json`.
7. If the browser asks for site access, grant the extension access to the website you want to use. Check the extension’s **Site access** setting if it does not run on that website.
8. Open or refresh a regular webpage that contains draggable images. Pages opened before the extension was installed or reloaded must be refreshed.
9. Drag an image and drop it into the floating collection area. The gallery should open or update with the collected image.
10. Test a single-image download. Then collect at least two images and test the ZIP export. Check the browser’s configured Downloads location.

The extension cannot run on some browser-protected pages, such as `chrome://` pages and the Chrome Web Store. If something fails, open the extensions page and check the extension’s **Errors** section or inspect the gallery page’s developer console.

### العربية

1. افتح صفحة المشروع على GitHub، ثم اختر **Code → Download ZIP**.
2. فك ضغط الملف الذي تم تنزيله. ويمكنك بدلاً من ذلك استنساخ المشروع باستخدام Git.
3. تأكد من وجود `manifest.json` و`jszip.min.js` وملفات الأيقونات المذكورة في ملف manifest داخل مجلد المشروع.
4. افتح صفحة الإضافات:
   - Chrome: اكتب `chrome://extensions` في شريط العنوان.
   - Microsoft Edge: اكتب `edge://extensions` في شريط العنوان.
5. فعّل **Developer mode**.
6. اضغط **Load unpacked** واختر مجلد المشروع بعد فك ضغطه — وهو المجلد الذي يحتوي على `manifest.json`.
7. إذا طلب المتصفح صلاحية الوصول إلى الموقع، اسمح للإضافة بالعمل عليه. وإذا لم تعمل، راجع إعداد **Site access** الخاص بالإضافة.
8. افتح أو حدّث صفحة ويب عادية تحتوي على صور قابلة للسحب. يجب تحديث الصفحات التي كانت مفتوحة قبل تثبيت الإضافة أو إعادة تحميلها.
9. اسحب صورة وأفلتها داخل مساحة التجميع العائمة. من المفترض أن تفتح صفحة المعرض أو تُحدّث الصور الموجودة فيها.
10. جرّب تنزيل صورة واحدة، ثم اجمع صورتين أو أكثر وجرّب تصديرهما كملف ZIP. ابحث عن الملفات في مجلد التنزيلات الذي حدده المتصفح.

قد لا تعمل الإضافة على بعض صفحات المتصفح المحمية، مثل صفحات `chrome://` ومتجر Chrome. إذا لم تعمل، افتح صفحة الإضافات وراجع قسم **Errors** الخاص بالإضافة، أو افحص وحدة تحكم المطور في صفحة المعرض.

## Using the Extension

1. Open a regular website containing images.
2. Drag an image with the mouse.
3. Drop it into the floating collection area.
4. Open the Image Collector gallery to review the collection.
5. Use the gallery controls:
   - **Select an image:** Click its preview or selection control.
   - **Remove an image:** Click the remove control. This removes it from the extension’s collection; it does not delete a file already downloaded.
   - **Select all / deselect all:** Select or deselect the collected images.
   - **Download selected:** Download the currently selected images.
   - **Download all:** Export the entire collection.
   - **Clear collection:** Remove all collected image records from the gallery.

## Download Behavior

### Downloading One Image

When the export contains one image, the extension downloads it directly rather than creating a ZIP file. The filename is based on the source domain and includes the `ImageCollector` suffix.

Example:

```text
ImageCollector/Single/example_com_1712345678900_ImageCollector.jpg
```

The destination is relative to the browser’s configured Downloads location.

### Downloading Multiple Images

When the export contains more than one image, the extension creates one ZIP archive. The archive contains a batch folder, and image filenames include the sanitized source domain, an index, and the `ImageCollector` suffix.

Example:

```text
ImageCollector_2026-12-20_16-45.zip
└── ImageCollector_2026-12-20_16-45/
    ├── example_com_01_ImageCollector.jpg
    ├── example_com_02_ImageCollector.webp
    └── another_site_net_01_ImageCollector.png
```

The current implementation identifies the source website in each filename. It does **not** create a separate subfolder for each source domain inside the ZIP.

ZIP compression groups the images into one archive, but may not significantly reduce their size because formats such as JPEG and WebP are already compressed.

## Image Quality and Source URLs

The extension uses a best-effort approach to find a useful image URL. It checks common `data-*` attributes first, then considers the largest entry declared in `srcset`, followed by the image’s `picture` source, `currentSrc`, and `src`. It also applies URL-cleanup heuristics for some common resizing patterns.

This does not guarantee that the downloaded file is the original or highest-resolution image. A website may only expose a thumbnail, use a private or temporary URL, or require a site-specific request. URL cleanup may also be unsuitable for some websites. A larger `srcset` candidate is not necessarily the original file.

## Permissions and Data Handling

The extension uses these permissions and access settings:

| Permission or access | Purpose                                                                       |
| -------------------- | ----------------------------------------------------------------------------- |
| `storage`            | Stores collected image records locally in the browser.                        |
| `tabs`               | Opens or checks the gallery tab.                                              |
| `downloads`          | Downloads individual images through the browser’s downloads API.              |
| Website access       | Allows the content script to run on matching webpages and detect image drags. |

The stored records include image URLs and source-page information, along with identifiers and timestamps used by the extension. The image files themselves are not stored in `chrome.storage.local`.

The current code does not send the collection to the developer’s website or to an extension backend. The gallery loads images from their original websites and may fetch them to build the ZIP. The interface also loads fonts from Google Fonts when the browser is online.

Because the content script is configured to match a broad range of websites, review the requested site access before installing the extension. Only install extensions from sources you trust.

## Known Limitations

- Some image hosts block requests from the gallery page through CORS or other access controls.
- Images that require a login, an active session, or a temporary signed URL may fail to load or export.
- A preview may appear while fetching that image for the ZIP still fails.
- `blob:` and `data:` image URLs may not work in every part of the collection and export flow.
- The extension does not guarantee that it can find the original or highest-resolution image.
- CSS background images and images drawn in a `canvas` are not necessarily detected as draggable images.
- Exporting many large images can use substantial browser memory while the ZIP file is being created.
- Some image URLs do not reveal their real file type. The extension may use a fallback file extension in those cases.
- A failed image fetch may result in that image being absent from the ZIP.

## Troubleshooting

### The Drop Area Does Not Appear

- Confirm that the extension is enabled.
- Confirm that it has site access for the page being tested.
- Refresh the webpage after installing or reloading the extension.
- Test on a normal webpage with an image that can be dragged.
- Do not test on a protected browser page such as `chrome://extensions`.

### The Image Does Not Appear in the Gallery

- Make sure the image was dropped inside the floating area.
- Check whether the gallery tab opened or needs to be refreshed.
- Reload the extension from the extensions page, then refresh the source webpage.

### ZIP Export Does Not Work

- Confirm that `jszip.min.js` is in the project folder beside `gallery.html`.
- Confirm that `gallery.html` loads `jszip.min.js` before `gallery.js`.
- Check the gallery page’s developer console for errors.
- The image host may block the request, or the image URL may have expired.

### The Downloaded Image Is Smaller Than Expected

- The website may provide only a resized image URL to the page.
- The extension’s URL selection is heuristic and cannot guarantee access to the original file.
- Try collecting the image from a page that exposes the original image or a higher-resolution source.

## Development

This project uses plain JavaScript, HTML, and CSS; it does not require a build step.

After editing extension files:

1. Open the browser’s extensions page.
2. Select **Reload** on the Image Collector extension.
3. Refresh any webpage where you want to test the content script.
4. Refresh the gallery tab if it is already open.

## Credits

**Elshafei Mohamed — Software Developer**

<!--citation:1-->

The ZIP export depends on JSZip. If distributing `jszip.min.js` with this project, retain the applicable upstream license and notices.

## License

No project license is specified yet. Add a `LICENSE` file to clarify the terms under which others may use, modify, or redistribute this project.
