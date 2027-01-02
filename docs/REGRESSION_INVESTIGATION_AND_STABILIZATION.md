# Media Collector — Regression Investigation and Stabilization Report

> **Phase status:** Phase 1–2 investigation document created **before** any repository source repair; Phase 3–6 minimal repairs, regression tests, full suite verification, preservation matrix, and final results completed. Sections 1–12 record the pre-repair investigation/plan; §17 records the implemented changes and final verification; §18 records the follow-up Issues 1–3 (download path/registration follow-up, Instagram native-header/toolbar safety, Gallery card redesign) with evidence, tests, and remaining external/manual checks.  
> **Repository:** `D:\Projects\Extentions\Media-Collector`  
> **HEAD at investigation:** `5a25eb7` (`docs: comprehensively update README and platform documentation`) plus uncommitted prior stabilization work in the working tree.  
> **Status labels used in this document:** `COMPLETED`, `PARTIAL`, `BLOCKED`, `NOT IMPLEMENTED`, `CONFIRMED`, `SUSPECTED`, `ENVIRONMENT`.

---

## 1. Executive Summary

The task was to investigate and stabilize Media Collector across old and newly added features, specifically:

- **(A)** Facebook/Instagram overlay actions reporting `Identity resolver module not loaded`.
- **(B)** Instagram hover overlay Collect/Download buttons lacking hover/highlight feedback and erroring on click.
- **(C)** Preserving working Instagram image drag-and-drop and checking for interference with overlay behavior.
- **(D)** Downloads still landing in the Downloads root and/or showing a Save As dialog.
- **(E)** Cross-feature regressions across identity resolution, downloads, overlay geometry, gallery, Facebook/Instagram flows, and legacy image drag/quality features.

### Investigation outcome (before repairs)

| Problem | Investigation status | Proven finding | Planned disposition |
|---|---|---|---|
| **A. Resolver not loaded** | `COMPLETED` | `manifest.json` runs both the MAIN-world content-script entry and the isolated-world entry at `document_start`, and both list `lib/media-identity-resolver.js`. In this Edge/Chromium build, duplicate content-script paths injected in the same document-start injection batch are delivered only to the first entry (MAIN), leaving `content.js` in the isolated world without `window.MediaCollectorIdentityResolver`. Removing the isolated entry's explicit `run_at: "document_start"` restores the resolver in **both** worlds. | Restore HEAD's default timing for the isolated entry (remove only `run_at: "document_start"`). |
| **B. Instagram overlay hover/click** | `COMPLETED` | Click failure is a downstream effect of A (`content.js` `resolveAndCollectVideo()` returns `Identity resolver module not loaded`). Missing hover/highlight is a separate confirmed bug: the overlay host is intentionally local with `z-index: 3`, while Instagram's transparent click layer (`#layer`, `z-index: 50`) sits above it. The button's CSS `.mc-action:hover` can therefore never match because `document.elementFromPoint(buttonCenter)` returns the covering layer, not the shadow-DOM button. JS hit-testing (`resolveOverlayActionAtPoint`) already resolves actions through local occluders, but no JS hover state existed. | Add JS-driven `is-hover` state using existing hit-testing, with matching shadow CSS. Keep z-index/local geometry and click capture unchanged. |
| **C. Instagram drag-and-drop** | `COMPLETED` (real-extension native drag verified) / `PARTIAL` (live Instagram still external) | Real unpacked-extension test confirms image pointerdown marks it draggable, native drag shows the drop container, dragover activates `drag-active`, and drop stores the highest variant with Instagram post/slide metadata. Overlay click capture did not break drag. No source fix needed. | Preserve drag code unchanged; add real unpacked-extension regression coverage. |
| **D. Downloads root / Save As** | `COMPLETED` code audit / `BLOCKED` for live user-profile verification | All runtime downloads go through `lib/download-service.js` with validated relative paths `Media Collector/{Images,Videos,Archives}/...`, `saveAs: false`, and `conflictAction: "uniquify"`. Real Edge runtime tests with clean profiles verify actual `DownloadItem.filename` and on-disk location under `DownloadsTest\Media Collector\...`, including when `prompt_for_download=true`. A controlled experiment proved that a foreign `chrome.downloads.onDeterminingFilename` listener calling `suggest()` with no filename overrides the path back to the default download root (and changes the filename). The extension itself registers no `onDeterminingFilename`. | No code change justified. Document diagnostics, manual checks for browser settings, policy, and other extensions, and exact verification commands. |
| **E. Cross-feature regressions** | `COMPLETED` baseline audit | All pre-existing automated suites passed before repair (see §13/§15). New real-extension regression test reproduces A/B failures on current code while drag passes. | Implement only A/B repairs, add tests, re-run all suites. |

### Key evidence highlights

1. **Real unpacked extension (Edge 159.0.4402.78, inline headless, synthetic HTTPS fixtures mapped to `instagram.com` / `facebook.com`):**
   - Current manifest: MAIN world `MediaCollectorIdentityResolver` = `object`; isolated world = `undefined`; isolated world has `MediaCollectorIdentityDom` = `object` and `MediaCollectorOverlayGeometry` = `object`.
   - Variant manifest with isolated entry `run_at` removed (default timing): **both** MAIN and isolated worlds have resolver = `object`.
   - Variant using a second renamed resolver file path also worked, confirming the dedupe is path-based across same-batch entries.
   - Moving the isolated entry first in manifest made isolated have resolver and MAIN lose it, confirming first-entry-wins behavior for duplicate paths in the same batch.
2. **Real click reproduction:** In the real unpacked extension, clicking Collect via CDP mouse events produced status text `Identity resolver module not loaded` with class `visible error`. With the manifest timing restored, the same click resolved identity, stored the video via background, and did not navigate the covering anchor.
3. **Hover reproduction and prototype verification:** Current code: hover button style stays default (`rgb(244, 244, 246)` / `rgba(8, 9, 12, 0.76)` / `rgba(255, 255, 255, 0.16)`), `btn.matches(':hover')` is `false`, `document.elementFromPoint` returns `layer`. With JS-driven `is-hover` prototype: computed color becomes `rgb(251, 191, 36)`, border `rgba(217, 119, 6, 0.7)`, background `rgba(17, 18, 22, 0.94)` despite `topAt: "layer"`. Highlight is suppressed when a fixed header covers the video.
4. **Download experiment:** In a clean temporary profile with `default_directory = <temp>/DownloadsTest`, runtime downloads landed at:
   - `DownloadsTest\Media Collector\Images\runtime.test_...jpg`
   - `DownloadsTest\Media Collector\Videos\...mp4`
   - `DownloadsTest\Media Collector\Archives\...zip` (see existing `tests/download-runtime.test.js`)
   - With `prompt_for_download=true`, the test download still targeted `DownloadsTest\Media Collector\Images\...` (no chooser in headless).
   - Adding a test-only `onDeterminingFilename` listener that called `suggest()` produced a filename directly under `DownloadsTest\` using a UUID name, demonstrating a concrete external override mechanism.
5. **Real extension drag test (prototype):** 25/25 checks pass on the fixed temp extension copy; baseline code fails 8 checks (resolver missing in IG/FB isolated worlds, Collect/Download clicks, hover style), while drag checks pass on both baseline and fixed code.

---

## 2. Architecture Overview

### 2.1 Runtime components

| Component | Path | Role |
|---|---|---|
| Manifest | `manifest.json` | MV3; permissions `downloads`, `tabs`, `storage`, `contextMenus`, `webRequest`; two content-script entries: MAIN world at `document_start` (`lib/media-utils.js`, `lib/media-identity-resolver.js`, `page-extractor.js`) and isolated world (`lib/media-identity-resolver.js`, `lib/media-identity-dom.js`, `lib/overlay-geometry.js`, `content.js`, `style.css`). |
| Page extractor | `page-extractor.js` | MAIN-world platform extractors and lookup bridge (`MC_LOOKUP_MEDIA` / `MC_LOOKUP_MEDIA_RESULT`). Captures `const R = window.MediaCollectorIdentityResolver` (line 11) for `canonicalUrlForMatch()` (line 1646+) and `matchesPinnedIdentity()` (line 1734+). |
| Identity resolver | `lib/media-identity-resolver.js` | Pure UMD module `MediaCollectorIdentityResolver`: URL normalization, identity extraction/validation, candidate grouping/scoring, conflict/evidence rules, `resolve()`, `buildSelectionSnapshot()`, `validatePinnedIdentity()`, `isSameMediaIdentity()`, `redactUrl()`, `STATUS`. |
| DOM identity collector | `lib/media-identity-dom.js` | UMD module `MediaCollectorIdentityDom`: snapshots video element/container/evidence, binds video elements, tracks pointer/attribute updates. Consumes resolver via `options.resolver` / `window.MediaCollectorIdentityResolver`. |
| Overlay geometry | `lib/overlay-geometry.js` | UMD helpers: local stacking constant `LOCAL_Z_INDEX = 3`, `chooseOverlayHost()` (video parent), `computeLocalPosition()`, `shouldShowOverlay()`. |
| Content script | `content.js` | Isolated-world orchestrator: image drag/drop (old feature), overlay creation/styles/hit-testing/capture handlers, identity snapshot/collection (`resolveAndCollectVideo`), page-extractor postMessage bridge, Facebook/Instagram DOM adapters, context menu handlers, hover detection. |
| Background service worker | `background.js` | Storage persistence, collected-items CRUD/dedupe/pinned identity protection, download queue/operations/diagnostics, Chrome downloads lifecycle listeners (`onChanged`, `onCreated`), context menus, gallery tab management. Loads `lib/media-utils.js`, `lib/media-identity-resolver.js`, `lib/download-state.js`. |
| Gallery | `gallery.html`, `gallery.js` | Extension page: collection UI, preview/lightbox, ZIP creation/filtering, single/item/selected/all downloads through centralized service, pending download claim/execution. Loads resolver, stream pipeline, download-state/paths/service. |
| Download helpers | `lib/download-state.js`, `lib/download-paths.js`, `lib/download-service.js` | Download lifecycle state machine; path/filename sanitization + `Media Collector/{Images,Videos,Archives}` target builder; single centralized `chrome.downloads.download` wrapper with `saveAs:false`, `uniquify`, validation, redacted diagnostics. |
| Styles | `style.css` | Legacy drag-and-drop container/HUD styles (fixed portal `#img-collector-container`); overlay shadow CSS is embedded in `content.js`. |
| Tests | `tests/` | Node unit/contract tests, page-injected Edge CDP fixtures, real unpacked-extension download runtime test; `tests/*` is gitignored (`.gitignore`). |

### 2.2 Identity-resolution flow (video overlay action)

1. `content.js` runs in the **isolated world**. At top level it captures `const IdentityResolver = window.MediaCollectorIdentityResolver || null` and `const DomIdentity = window.MediaCollectorIdentityDom || null` (lines 8–9).
2. `getIdentityCollector()` (line 1340) creates the DOM collector only if both `DomIdentity` and `IdentityResolver` exist.
3. On overlay Collect/Download click, `handleVideoOverlayAction()` calls `resolveAndCollectVideo()` (line 1461).
4. `resolveAndCollectVideo()` immediately guards: if `!resolver || !collector`, returns `{ success:false, status:'unresolved', reason:'Identity resolver module not loaded' }`.
5. Otherwise it snapshots the selected video, builds fingerprint/DOM context, performs MAIN-world `lookupPageExtractor()` via `window.postMessage` roundtrip, requests background network candidates (`getMediaCandidates`), runs `resolver.resolve()`, optionally refreshes extractor once if `NEEDS_EVIDENCE`, then sends `addImage` to background with pinned identity fields + `selectionSnapshot` + `autoDownload` flag (Download=true, Collect=false).
6. MAIN-world `page-extractor.js` handles `MC_LOOKUP_MEDIA` and replies with `MC_LOOKUP_MEDIA_RESULT`; in isolated world the reply is visible with `event.source === window` (verified in real extension).

### 2.3 Overlay rendering and hit-testing flow

1. `document.addEventListener("mousemove", ..., true)` (line 2583) delegates hover detection: finds videos through `composedPath()`/`elementsFromPoint()`, handles Instagram/Facebook and supported-host cases, calls `showVideoOverlayFor(video)`.
2. `ensureVideoOverlay()` (line 2028) creates `<mc-video-overlay data-mc-overlay="1">` with inline styles: `position:absolute`, `z-index:3` (`OVERLAY_LOCAL_Z_INDEX` from `lib/overlay-geometry.js`), `pointer-events:none`, hidden initially. It attaches open shadow root containing `OVERLAY_STYLE_TEXT` and `.mc-toolbar` with `.mc-action` buttons (`collect`, `download`).
3. `showVideoOverlayFor(video)` appends the host into the video's parent element (`chooseOverlayHost`), positions it via `computeLocalPosition`, sets visible/opacity, starts `requestAnimationFrame` reposition loop.
4. Click/pointer handling uses **window capture** listeners registered at lines 2366–2370 (`pointerdown`, `mousedown`, `pointerup`, `mouseup`, `click`). `onOverlayClickCapture()` resolves the point through `resolveOverlayActionAtPoint()`:
   - `getOverlayActionAtPoint(x, y)` checks button bounding rects.
   - `document.elementsFromPoint(x, y)` finds the top element.
   - If top is an overlay/video, accept; otherwise `isLocalMediaOccluder(topEl, video, buttonRect)` accepts transparent local media layers (same local neighborhood, sufficient coverage, not fixed/sticky external chrome, not modal) while rejecting fixed headers/modals outside the media subtree.
5. If accepted, capture listener stops propagation and calls `handleVideoOverlayAction()` directly. The click never needs to reach the shadow button, which is why clicks work even when a site layer is painted above.
6. Visual hover was originally CSS-only (`.mc-action:hover:not(:disabled)`, lines 964–968). Because the page layer above the overlay is the actual hit target, `:hover` never matches the button in the real-world covered-layer scenario.

### 2.4 Download flow

1. Overlay Collect sends `addImage` with `autoDownload:false`; Download sends `autoDownload:true`.
2. Background `addImage` (line 1383) dedupes by identity/URL, stores item, and for `autoDownload` calls `applyQueueItemDownload(item)` setting `downloadState = downloading`, `downloadPendingStart = true`.
3. Background `notifyGalleryUpdated()` (line 812) opens the gallery tab if not open; gallery `processPendingDownloads()` (gallery.js line 1368) calls `claimPendingDownload`, then `performClaimedDownload()` (line 1298).
4. Gallery builds target with `MediaCollectorDownloadPaths.buildDownloadTarget()` (lib/download-paths.js line 116) → `relativePath = Media Collector/{Images|Videos|Archives}/<sanitized filename>`, `conflictAction:'uniquify'`, `saveAs:false`.
5. `dispatchChromeDownload()` (gallery.js line 1206) delegates to `MediaCollectorDownloadService.startDownloadDetailed()` (lib/download-service.js line 69), which validates path with `/^Media Collector\/(Images|Videos|Archives)\/[^/]+$/` and calls `chrome.downloads.download` with `saveAs:false`, `conflictAction:'uniquify'`.
6. Diagnostics record requested options (redacted URL), returned download id, and actual filename from `Downloads.onCreated`/`onChanged`; background finalizes lifecycle on `state.complete`/`interrupted`.
7. ZIP downloads use the same service via `buildAndDownloadZip()` → `downloadBlobWithTarget()`.

### 2.5 Instagram image drag-and-drop flow (old + new interaction)

1. `content.js` window-capture `pointerdown` (line 585): on instagram.com, non-touch, left button, resolves eligible Instagram image (`getInstagramDragImageFromEventTarget` / `isInstagramEligibleImage`), marks `draggable=true`, sets `-webkit-user-drag: element`, stores `pointerDragState`.
2. `pointermove` (line 600) past 8px starts drag state via `startDragStateForImage()`: extracts all variants (Max Quality engine), computes Instagram carousel metadata (`platform`, `postId`, `postUrl`, `slideIndex`, `slideCount`, `pageUrl`, `mediaType`), shows fixed `#img-collector-container`.
3. Native drag path: window-capture `dragstart` (line 649) and document-capture `dragstart` (line 693) mark image draggable, start drag state, set `text/uri-list` and `text/plain`, stop immediate propagation to bypass site cancellation.
4. Drop container `dragover` adds `.drag-active`; `drop` reads `draggedImageUrl` or transfer data and calls `submitDraggedImage()` → `chrome.runtime.sendMessage({ action:'addImage', ... })`; background dedupes and stores item with metadata.
5. Pointer fallback path: if native drag does not start, pointerup over drop container calls `completePointerDragDrop()`.

---

## 3. Feature Evolution

| Era / commit | Key features introduced | Relevant files |
|---|---|---|
| `ddeb2e8` — v1.2 launch | Image collection, drag & drop capture with drop container/HUD/thumbnail, Max Quality engine (`extractAllVariants`), gallery, ZIP export, context-menu capture, popup | `content.js`, `gallery.js`, `gallery.html`, `background.js`, `style.css`, `manifest.json`, `jszip.min.js` |
| `5567354` — video support expansion | Video page extractor for platforms, identity resolver + DOM collector architecture, video overlay with Collect/Download, background video queue/stream pipeline (DASH/HLS/mux), gallery video lightbox/preview, styling; added MAIN-world content script entry with resolver + page-extractor, and isolated entry with resolver + DOM collector + content | `page-extractor.js`, `lib/media-identity-resolver.js`, `lib/media-identity-dom.js`, `background.js`, `content.js`, `gallery.js`, `manifest.json`, `lib/stream-pipeline.js`, `lib/mediabunny.cjs` |
| `095bc02`, `a36b50d`, `5a25eb7` | README/docs updates, screenshots | docs only |
| Uncommitted prior stabilization (working tree at task start) | Centralized download service (`lib/download-service.js`), path helpers (`lib/download-paths.js`), state machine (`lib/download-state.js`), overlay geometry (`lib/overlay-geometry.js`), local overlay host/low z-index, click capture hit-testing/local occluder handling, Facebook Reels/homepage fixes, Instagram carousel drag + metadata/dedupe, gallery preview/scaling/ZIP filtering, README updates | Modified: `README.md`, `background.js`, `content.js`, `gallery.html`, `gallery.js`, `lib/media-identity-dom.js`, `manifest.json`, `style.css`; new: `lib/download-paths.js`, `lib/download-service.js`, `lib/download-state.js`, `lib/overlay-geometry.js` |

### Critical manifest evolution detail

At HEAD `5567354`/`5a25eb7`, `manifest.json` had:

```json
{
  "matches": ["<all_urls>"],
  "js": ["lib/media-identity-resolver.js", "lib/media-identity-dom.js", "content.js"],
  "css": ["style.css"]
}
```

(no `run_at`, so the isolated entry used the default `document_idle`).

The uncommitted prior stabilization changed it to:

```json
{
  "matches": ["<all_urls>"],
  "js": ["lib/media-identity-resolver.js", "lib/media-identity-dom.js", "lib/overlay-geometry.js", "content.js"],
  "css": ["style.css"],
  "run_at": "document_start"
}
```

Adding `"run_at": "document_start"` is what introduced Regression A in Chromium/Edge content-script injection.

---

## 4. Reported Problems

1. **A — Facebook/Instagram “Identity resolver module not loaded”**
   - Observed on overlay Collect/Download clicks on instagram.com and facebook.com.
   - Status element `#mc-identity-status` shows visible error text `Identity resolver module not loaded`.
2. **B — Instagram hover overlay buttons missing hover/highlight feedback and erroring on click**
   - Buttons appear but do not visually highlight when the pointer is moved over them.
   - Clicking them fails with the error in A.
   - Existing page-injected tests asserted clicks worked and button presence, but not CSS visual hover states and not the isolated-world resolver path.
3. **C — Preserve working Instagram image drag-and-drop / check interference**
   - Need to ensure overlay capture listeners, local host, hover detection, and new hit-testing do not break native/pointer drag or carousel metadata/dedupe.
4. **D — Downloads still landing in Downloads root / Save As dialog**
   - Even after centralizing downloads, user reports files landing in the root Downloads folder and/or Save As dialog appearing.
5. **E — Cross-feature regressions**
   - Must not break identity resolver thresholds/validation, download states/lifecycle/ZIP filtering, local overlay positioning, Facebook homepage/Reel fixes, gallery preview/scaling/ZIP, Instagram carousel drag + metadata/dedupe, legacy Max Quality/drag/ZIP features.

---

## 5. Per-Problem Investigation

### 5.1 Problem A — Resolver missing in isolated world

**Method:** Real unpacked extension loaded in Microsoft Edge 159.0.4402.78 (`--load-extension`, temp profile, local HTTPS fixture mapped to instagram.com, CDP `Runtime.enable` capturing execution contexts). Evaluated globals inside both the page MAIN world and the extension's isolated world.

**Observed (current working tree):**

| World | `MediaCollectorIdentityResolver` | `MediaCollectorIdentityDom` | `MediaCollectorOverlayGeometry` | `MediaCollectorUtils` |
|---|---|---|---|---|
| MAIN | `object` | `undefined` | `undefined` | `object` |
| Isolated (`Image Collector`) | `undefined` | `object` | `object` | `undefined` |

**Manifest variant experiments (temp copies of extension, same real browser):**

| Variant | MAIN resolver | Isolated resolver | Conclusion |
|---|---|---|---|
| Current (both entries `document_start`, same resolver path) | `object` | `undefined` | Reproduces bug |
| Isolated entry without `run_at` (default `document_idle`) | `object` | `object` | **Fix works**; restores HEAD timing |
| Isolated entry uses copied file `lib/media-identity-resolver-iso.js` at `document_start` | `object` | `object` | Confirms duplicate path is cause; duplication avoided |
| Isolated entry listed first in manifest (`document_start`) | `undefined` | `object` | Confirms first-entry-wins for same-batch duplicate path |
| Resolver removed from MAIN entry | `undefined` | `object` | Would break `page-extractor.js` full resolver helpers |

**Click reproduction:**
- Current code: real CDP click on overlay Collect produced `#mc-identity-status` text `Identity resolver module not loaded`, class `visible error`, button reverted to default `Collect`.
- Isolated entry timing restored: click produced identity resolution log, item added to `chrome.storage.local` via background, no resolver error, covering anchor not navigated; Download click also reached the autoDownload pipeline.

**Important secondary check:** `window.postMessage` bridge works from isolated world to MAIN `page-extractor.js`: isolated-world listener received `MC_LOOKUP_MEDIA_RESULT` with `event.source === window`, `matchedId: "111111"`, `identitySource: "dom-permalink"`. So cross-world messaging is not the problem.

**Why resolver matters in both worlds:**
- Isolated `content.js` needs `IdentityResolver.resolve`, `STATUS`, `buildSelectionSnapshot`, `redactUrl`; `lib/media-identity-dom.js` needs `normalizeUrl`/`redactUrl`.
- MAIN `page-extractor.js` takes `const R = window.MediaCollectorIdentityResolver || null` (line 11) and uses `R.normalizeUrl` in `canonicalUrlForMatch` (line 1648) and `R.isSameMediaIdentity` in `matchesPinnedIdentity` (line 1736). These have fallbacks, but removing resolver from MAIN would silently change identity matching/pinned-conflict validation. That violates the requirement not to bypass or weaken identity resolution.

### 5.2 Problem B — Hover feedback and click error

**Click error:** confirmed to be the same as Problem A (isolated world missing resolver). No separate click-path defect was found once resolver loads.

**Missing hover visual:**
- Shadow CSS includes `.mc-action:hover:not(:disabled)` changing background to `rgba(17,18,22,0.94)`, border to `rgba(217,119,6,0.7)`, color to `#fbbf24` (content.js lines 964–968).
- Overlay host has inline `pointer-events: none` and `z-index: 3` (local stacking requirement); toolbar has `pointer-events: auto` inside shadow root.
- Fixture page has transparent link layer `#layer` over the shell with `z-index: 50`.
- `document.elementFromPoint(buttonCenter)` returns `#layer`.
- Real extension hover check at button center: `btn.matches(':hover') === false`, computed style remained default `color: rgb(244, 244, 246)`, `background: rgba(8, 9, 12, 0.76)`, `border: rgba(255, 255, 255, 0.16)`, class `mc-action mc-collect`.
- Existing click capture logic still functions because `resolveOverlayActionAtPoint()` explicitly allows local media occluders. That logic was simply never used for hover styling.
- Fixed-header occlusion requirement: when the video scrolls behind a fixed page header, the header is not a local media occluder, so clicks are rejected and hover must also not highlight.
- Prototype fix in temp copy added `is-hover` class via `resolveOverlayActionAtPoint()` from `mousemove` and matching CSS. Verification: `class: "mc-action mc-collect is-hover"`, computed color `rgb(251, 191, 36)`, border `rgba(217, 119, 6, 0.7)`, background `rgba(17, 18, 22, 0.94)` even though `topAt: "layer"`. Fixed header case: no `is-hover`, default style, header receives click and no overlay action fires.

### 5.3 Problem C — Instagram drag-and-drop and interference

**Code audit:**
- Drag listeners registered before overlay capture listeners (`pointerdown` window capture at line 585; overlay capture at 2366+).
- Overlay capture handlers only stop events when `resolveOverlayActionAtPoint()` returns a button hit; pointer events elsewhere on images return null and pass through.
- Overlay host is mounted only for videos and has `pointer-events:none`; drag images are not videos.
- Hover detector hides overlay when leaving video/overlay rect.
- Drag handlers include native `dragstart` capture plus pointer fallback; existing page-injected tests cover native and pointer paths, metadata, lazy slides, dedupe, avatar exclusion, generic drag.

**Real unpacked-extension prototype verification (25/25 checks):**
- On instagram.com fixture with `<img draggable="false" srcset="pic-360 360w, pic-1080 1080w">` inside `<article><a href="/p/POST123/">`:
  - After pointerdown, `img.draggable` becomes `true`.
  - CDP mouse drag triggers native dragstart (`Input.setInterceptDrags`), drop container becomes visible.
  - Dispatching intercepted drag data `dragEnter`/`dragOver`/`drop` at the drop container activates `drag-active`.
  - Drop stores item in `chrome.storage.local` with highest variant `pic-1080.jpg`, `platform: "instagram"`, `postId: "POST123"`, `slideIndex: 0`, `slideCount: 1`.
  - Page does not navigate away from fixture.
- Baseline (unfixed) code also passed all drag checks, confirming no drag regression from prior work and no interference from the fix prototype.

**Residual live risk:** Real Instagram may use shadow DOM/React recycling, lazy slide activation, or pointer/touch semantics that synthetic fixture does not fully reproduce. Documented as external/live verification, not a code change.

### 5.4 Problem D — Download location and Save As

**Code audit (source grep for download entry points):**
- Only runtime call to `chrome.downloads.download` is `lib/download-service.js` line 96.
- `buildChromeDownloadOptions()` (lines 35–44) always validates path against `/^Media Collector\/(Images|Videos|Archives)\/[^/]+$/` and returns `saveAs: false`, `conflictAction: target.conflictAction || 'uniquify'`.
- `lib/download-paths.js` builds sanitized relative paths `Media Collector/Images`, `Media Collector/Videos`, `Media Collector/Archives`; no absolute paths or `..`.
- Gallery single/image/video/ZIP/pending/fallback flows all go through `dispatchChromeDownload()` (gallery.js line 1206) → `DownloadService.startDownloadDetailed()`.
- No `<a download>`, `window.open`, or direct blob anchor click exists in runtime code (only CSS/HTML reference / helper usage).
- Background stores download diagnostic intended vs actual filename; `chrome.downloads.onCreated` and `onChanged` capture actual `DownloadItem.filename` and completion state.
- Extension registers **no** `chrome.downloads.onDeterminingFilename` listener.

**Experiments:**

1. **Clean-profile real Edge runtime tests** (`tests/download-runtime.test.js`): verified actual options passed and actual `DownloadItem.filename` / on-disk files under `DownloadsTest\Media Collector\{Images,Videos,Archives}\...` (22 pass prior baseline).
2. **`prompt_for_download` variants** (temp script `tests/tmp-download-prompt.js`):
   - `prompt_for_download=false`: DownloadItem filename `...\DownloadsTest\Media Collector\Images\runtime.test_...jpg`, file on disk at same path.
   - `prompt_for_download=true`: DownloadItem filename `...\DownloadsTest\Media Collector\Images\runtime.test_...jpg` (in headless, no chooser; file `.crdownload` while in progress).
   - Confirms `saveAs:false` and relative path are honored by the browser in both clean profiles.
3. **Foreign `onDeterminingFilename` override experiment:** When a listener (in test-only extension page) registered `chrome.downloads.onDeterminingFilename.addListener((item, suggest) => { ...; suggest(); })`, the resulting `DownloadItem.filename` changed to `...\DownloadsTest\<uuid>.jpg` (root of download directory) and the intended subfolder/name was lost. Removing that listener restored `DownloadsTest\Media Collector\Images\...`.
4. **Browser limitations:** Chrome Downloads API resolves relative filename under the browser's configured default download directory. It cannot override enterprise/user policy, default directory changes, or another extension overriding downloads via `onDeterminingFilename` or download manager integrations.

**Conclusion:** No repository bug found for D. User-profile symptoms are `BLOCKED` on external environment verification (settings/policy/other extensions). The extension has diagnostics (`downloadDiagnostics` in `chrome.storage.local`) to show requested vs actual filename.

### 5.5 Problem E — Cross-feature regression audit

Baseline automated tests (run at task start and spot-checked during investigation) all passed:

- `media-utils` 11 pass
- `media-identity-resolver` 28 pass
- `background` pass
- `download-state` 16 pass
- `download-lifecycle` 18 pass
- `download-service` 6 pass
- `overlay-geometry` 6 pass
- `gallery-contract` 6 pass
- `facebook-reels-resolver` 5 pass
- `instagram-browser-tests.js` 29 pass / 0 fail (page-injected fixture)
- `download-runtime.test.js` 22 pass / 0 fail (real unpacked Edge)
- Other documented CDP fixtures (`overlay-dom-test`, `identity-dom-test`, `facebook-browser-tests`, `extractor-test`, `mux-test`) are part of regression plan; see §15 for commands.

Gap found: no test loaded the actual unpacked extension and inspected both MAIN and isolated worlds, hover computed style, or real backend storage for overlay clicks/drag.

---

## 6. Proven Root Causes (paths / functions / code references)

### RC-1 — Content-script duplicate injection across worlds at `document_start` (Problem A) — `CONFIRMED`

- **Path:** `manifest.json` lines 18–28.
- **Code:**
  - MAIN entry lines 19–21 lists `lib/media-identity-resolver.js` with `"run_at": "document_start"`.
  - Isolated entry line 25 lists same `lib/media-identity-resolver.js` and line 27 adds `"run_at": "document_start"`.
- **Behavior:** In this Chromium/Edge engine, listing the same content-script file path in two content-script entries injected in the same `document_start` batch results in the script being loaded only in the first entry's world (MAIN). The isolated entry's remaining files load, but resolver is missing.
- **Impact:** `content.js` line 8 `const IdentityResolver = window.MediaCollectorIdentityResolver || null` is null; `getIdentityCollector()` (line 1340) returns null; `resolveAndCollectVideo()` (lines 1463–1467) returns `Identity resolver module not loaded`; both Collect and Download buttons fail.
- **Introduced by:** uncommitted manifest change adding `"run_at": "document_start"` to the isolated entry. HEAD had default `document_idle` for isolated entry and worked (verified in variant test).

### RC-2 — CSS `:hover` cannot match when local site layer covers shadow host (Problem B hover) — `CONFIRMED`

- **Paths/lines:**
  - `content.js` lines 964–968 shadow CSS `.mc-action:hover:not(:disabled)`.
  - `content.js` lines 2036–2051 host inline styles `z-index: 3` (`OVERLAY_LOCAL_Z_INDEX` from `lib/overlay-geometry.js` line 17) and `pointer-events: none`.
  - `content.js` lines 2326–2338 `resolveOverlayActionAtPoint()`, lines 2287–2324 `isLocalMediaOccluder()`.
  - Instagram/Facebook fixtures layer `z-index: 50` over shell.
- **Behavior:** The site's transparent click layer is the pointer hit target above the overlay button, so the shadow button does not match `:hover`; CSS-only feedback never activates. Existing click logic works via coordinate resolution, but no JS hover state was implemented.
- **Prototype fix verified:** `is-hover` toggled by `resolveOverlayActionAtPoint()` in mousemove + CSS selector `.mc-action.is-hover:not(:disabled)`. Clear state on hide/mouseleave/scroll/resize.

### RC-3 — Overlay click error is downstream of RC-1 (Problem B click) — `CONFIRMED`

- **Path:** `content.js` lines 1463–1467 guard in `resolveAndCollectVideo()`.
- No separate click routing failure in real extension after resolver present; real click succeeded and preventing page navigation worked.

### RC-4 — External download override/settings, not repository download code (Problem D) — `CONFIRMED MECHANISM` / `ENVIRONMENT`

- **Path:** `lib/download-service.js` lines 19, 35–44, 69–114; `lib/download-paths.js` lines 16–22, 105–139; `gallery.js` line 1206 dispatch; `background.js` lines 902–1003, 1142–1169 diagnostics/lifecycle.
- **Confirmed:** extension always uses relative `Media Collector/...`, `saveAs:false`, `uniquify`; clean-profile runtime paths correct; foreign `onDeterminingFilename` listener `suggest()` reproduces root placement.
- **Suspected/External for user's profile:** another extension managing downloads, Chrome/Edge download settings or enterprise policy, profile default directory changed, or a corrupted/old extension version loaded in the profile without reloading the unpacked extension.
- **Not a proven code defect in repository.**

### Drag / old features — no root cause found

- Drag code paths unchanged and passing page-injected tests plus new real-extension native drag test.
- No evidence overlay capture prevents drag or image eligibility/metadata extraction.

---

## 7. Explanations

### 7.1 Why the resolver issue appeared after prior stabilization

The prior stabilization wanted content script listeners (drag/overlay) ready early and added `"run_at": "document_start"` to the isolated entry. That made both content-script entries run in the same document-start batch. Chromium deduplicated `lib/media-identity-resolver.js` by path across the two worlds, assigning it only to the first (MAIN) entry. Previously the isolated entry ran at default `document_idle`, after the MAIN `document_start` injection, so both worlds received resolver (verified by variant test).

### 7.2 Why page-injected tests missed it

`tests/instagram-interaction-test.html`, `tests/facebook-homepage-overlay-test.html`, `tests/overlay-dom-test.html`, etc. load `content.js` via `<script src="/content.js">` in the page's MAIN world with a mock `window.chrome`. In that world:
- `window.MediaCollectorIdentityResolver` is already defined by the page's own script tags.
- There is no isolated world, no manifest content-script dedupe, no real background worker, no real `chrome.storage`.
- Tests passed click assertions because resolver existed and mock background returned success.
Real unpacked-extension test exposed the difference.

### 7.3 Why local z-index design caused hover but not click

The overlay must participate in the page's local stacking context (low `z-index: 3`) so fixed headers can cover it and it remains attached to the video container. Instagram/Facebook often have a transparent full-surface link layer above the video with a higher local z-index. Click capture bypasses hit-target limitations via coordinate geometry (`elementsFromPoint` + local occluder rules), but CSS `:hover` follows the actual hit target. JS hover state using the same resolver/hit-testing restores visual feedback without raising z-index or breaking fixed-header occlusion.

### 7.4 Why downloads might still land in root / prompt Save As

Chrome/Edge's `chrome.downloads.download` resolves the relative `filename` under the browser's configured default download directory. The extension cannot control:
- Browser setting "Ask where to save each file before downloading" behavior in every UI context (though `saveAs:false` is passed and clean/profile tests honor it).
- Enterprise policy / managed download directory / download restrictions.
- Other extensions (download managers, `onDeterminingFilename` listeners calling `suggest()` with no filename or another path).
- A loaded unpacked extension copy in the user's browser that is stale (needs reload) or has outdated files.
- URL servers specifying `Content-Disposition` when no filename is given (here filename always given and validated).

Controlled experiment proved a foreign `onDeterminingFilename` listener calling `suggest()` can force the default root name, matching the "Downloads root" symptom. Clean-profile real runtime test proved our current code honors subfolders and `saveAs:false`.

---

## 8. Git History

```
5a25eb7 (HEAD -> main, origin/main) docs: comprehensively update README and platform documentation
5567354 feat: expand Media Collector with video support and gallery enhancements
095bc02 fix ScreenShots place in readme file
a36b50d docs: fix screenshots preview rendering
ddeb2e8 feat: launch Image Collector v1.2 — premium drag & drop, Max Quality engine & ZIP export
```

Relevant commit contents:
- `ddeb2e8`: added legacy image collector (`manifest.json` 35 lines, `content.js`, `gallery.js`, `gallery.html`, `background.js`, `style.css`, `jszip.min.js`, icons, README).
- `5567354`: major video/gallery expansion: `page-extractor.js` (+1935), `lib/media-identity-resolver.js` (+1323), `lib/media-identity-dom.js` (+459), `lib/media-utils.js` (+775), `lib/stream-pipeline.js` (+891), `lib/mediabunny.cjs`, `lib/mp4box.all.min.js`, updated `content.js` (+1530 changed), `background.js`, `gallery.js`, `gallery.html`, `style.css`, `popup.*`, `manifest.json` (+20 change). This commit introduced the dual content-script entries (MAIN with `media-utils.js`, `media-identity-resolver.js`, `page-extractor.js` at `document_start`; isolated with `media-identity-resolver.js`, `media-identity-dom.js`, `content.js` and default timing).
- Working tree (uncommitted at task start): modified `README.md`, `background.js`, `content.js`, `gallery.html`, `gallery.js`, `lib/media-identity-dom.js`, `manifest.json`, `style.css`; untracked `lib/download-paths.js`, `lib/download-service.js`, `lib/download-state.js`, `lib/overlay-geometry.js`.
- `manifest.json` working-tree diff vs HEAD adds `lib/overlay-geometry.js` and `"run_at": "document_start"` to the isolated entry — the trigger for RC-1.
- `tests/*` is gitignored (`.gitignore` contains `tests/*`), so test files are present in workspace but not tracked unless force-added later.

No reset/revert of any prior work is planned; repairs are forward-only minimal edits on top of current working tree.

---

## 9. Old vs New Feature Interaction

| Interaction | Analysis | Result |
|---|---|---|
| **Content-script world/timing vs resolver** | New MAIN-world extractor entry + isolated overlay/content entry both share resolver; adding `document_start` to isolated entry created same-batch duplicate path across worlds. | Root cause of A/B click; fix isolated timing. |
| **Local overlay z-index vs site click layer** | Local z-index (`3`) preserves fixed-header stacking but allows page click layers above; click handled via capture + geometry; hover styling ignored geometry. | Click worked; hover broken; add JS hover class based on geometry. |
| **Overlay capture handlers vs Instagram image drag** | Overlay handlers only intercept when point resolves to overlay action; images/other points pass through. Overlay host only exists near videos, pointer-events none on host itself. Window pointerdown drag listener registered before overlay listeners. | No interference found; real-extension drag test passes on baseline and fixed. |
| **Drag pointer/native handlers** | Native dragstart capture stops site cancellation; pointer fallback handles blocked native drag; drop container receives native drag events. | Verified native path real extension; pointer fallback synthetic tests pass. |
| **Centralized download service vs gallery states/ZIP** | All download entry points call `DownloadService`; path validation rejects unsafe paths; state lifecycle confirms browser completion; ZIP uses archive target. | Audit confirms single path; tests pass. |
| **Old Max Quality engine vs Instagram metadata/dedupe** | Drag `startDragStateForImage` extracts all variants then picks first; metadata passed through payload to background; background dedupes by URL/variants. | Real extension drag test confirms highest variant + metadata; existing dedupe tests pass. |
| **Pinned identity / refresh vs resolver** | Background refuses immutable identity changes; gallery `applyFreshItem` validates pinned identity using resolver; page-extractor `matchesPinnedIdentity` uses resolver helper. | Removing resolver from either world would weaken; fix preserves both. |
| **Facebook homepage/Reel fixes vs hover JS** | Hover JS must respect fixed header occlusion and local fixed media viewer rules already encoded in `isFixedOrStickyPageChrome`/`isLocalMediaOccluder`. | Prototype verified IG fixed header; existing FB fixture still validates fixed header + local viewer click. |

---

## 10. Confirmed / Suspected / Environment Issues

| ID | Classification | Issue | Evidence |
|---|---|---|---|
| I-1 | `CONFIRMED` code regression | Resolver missing in isolated world due to duplicate path + both entries `document_start` | Real Edge worlds table + manifest variants |
| I-2 | `CONFIRMED` code defect | Hover highlight never activates when local transparent site layer is above shadow host | Real Edge elementFromPoint + matches(':hover') false + computed styles |
| I-3 | `CONFIRMED` downstream | Collect/Download clicks show resolver error | Real Edge click status `Identity resolver module not loaded`; fixed when resolver present |
| I-4 | `CONFIRMED` not defect | Clean-profile downloads go to `Downloads/Media Collector/{Images,Videos,Archives}` with saveAs false | `download-runtime.test.js` real Edge output; prompt variant test |
| I-5 | `SUSPECTED` external mechanism (confirmed in experiment) | Another extension's `onDeterminingFilename` hook overrides intended path to default root | Test listener `suggest()` forced UUID root filename |
| I-6 | `ENVIRONMENT` (unverified user profile) | Browser profile setting/policy/other extension/stale unpacked copy causing downloads root or Save As dialog | Cannot access user's actual Chrome profile; documented manual checks |
| I-7 | `ENVIRONMENT` / `BLOCKED` | Chrome not installed in test environment; verification used Microsoft Edge 159 headless with synthetic HTTPS fixtures | No live logged-in Instagram/Facebook profile in test environment |
| I-8 | `CONFIRMED` preservation | Instagram image drag-and-drop works in real unpacked extension baseline and fixed prototype | Real Edge CDP intercept drag test |
| I-9 | `SUSPECTED` live-site risk | Live Instagram/Facebook DOM/markup/SPA recycling may differ from fixtures | Requires manual live check |
| I-10 | `PARTIAL` coverage | Pointer fallback drag covered only synthetic page-injected tests; real extension test covered native drag path | Existing `instagram-browser-tests.js` + new real extension test |

---

## 11. Solution Options and Risks

### 11.1 Resolver loading fix

| Option | Description | Pros | Risks / why not chosen |
|---|---|---|---|
| **A. Remove resolver from MAIN entry** | Only isolated entry loads resolver; `page-extractor.js` falls back | No duplicate path | `page-extractor.js` line 11 `R` becomes null; `canonicalUrlForMatch`/`matchesPinnedIdentity` fall back to weaker approximations, silently altering identity/pinned-conflict validation. Violates preserve resolver architecture/thresholds. **Rejected.** |
| **B. Duplicate resolver file under second path** | e.g. copy to `lib/media-identity-resolver-iso.js` for isolated entry | Both worlds get full resolver even at document_start (verified variant) | Duplicates ~59KB module, future drift risk, violates minimal maintenance/duplication preference. Works but unnecessary. **Rejected.** |
| **C. Remove isolated `run_at: "document_start"` (restore default `document_idle`)** | Keeps resolver file listed in both entries, lets MAIN load early and isolated load default after | Zero code duplication; both worlds get resolver (verified variant); restores HEAD timing; isolated listeners still registered before user interaction; all existing tests unaffected | Slightly later overlay/drag listener registration (default `document_idle`). No known need for document_start on isolated entry; content.js handles `document.documentElement` null case and scans existing videos/observes DOM. **Chosen.** |
| **D. Dynamic/runtime script injection or message-proxied resolver** | Fetch/eval or proxy resolver via page bridge | Could keep document_start | Race conditions, CSP/eval restrictions, large rewrite, async mismatches; overkill. **Rejected.** |

### 11.2 Hover feedback fix

| Option | Description | Pros | Risks / why not chosen |
|---|---|---|---|
| **A. Raise overlay z-index above page layers** | e.g. high local/global z-index | CSS `:hover` would work | Breaks fixed header/modal occlusion requirement and local stacking design from prior work; can cover site UI/capture clicks. **Rejected.** |
| **B. JS-driven `is-hover` state using `resolveOverlayActionAtPoint()`** | On mousemove, toggle `is-hover` on matching button when hit-test resolves (respects local occluder/fixed header rules); CSS selector matches `.is-hover`; clear on hide/mouseleave/scroll/resize | Preserves z-index/local geometry/click path; consistent with existing hit-testing; small isolated code; verified in real extension and fixed-header case | Adds tiny mousemove DOM class work; must clear stale state on hide/scroll/resize/mouseleave. **Chosen.** |
| **C. Change `pointer-events` / overlay wrapper** | Make host capture hover somewhere | Might allow CSS hover | Shadow host is `pointer-events:none`; even if host intercepted, would block page layer interactions and fixed-header behavior; not minimal. **Rejected.** |

### 11.3 Drag-and-drop

- No source code change. Preserve existing drag listeners/logic untouched.
- Add real unpacked-extension drag regression test; keep existing page-injected pointer/native tests.

### 11.4 Downloads

| Option | Description | Pros | Risks |
|---|---|---|---|
| **A. No code change** | Keep centralized service; add/document diagnostics + manual checks | Avoids touching working download implementation; clean-profile proof stands | User still needs to check profile/other extensions/policy externally |
| **B. Register `onDeterminingFilename` in extension to force path** | Hook filename determination in background/gallery | Could override some path changes | Dangerous/conflicts with other extensions; Chrome event ordering/undefined races; may break user choice and violates minimal scope; not justified without confirmed code bug. **Rejected.** |
| **C. Change `saveAs` or filename logic** | e.g. absolute path | Not supported by Chrome Downloads API (relative only); absolute path rejected/invalid | Violates API constraints. **Rejected.** |

Chosen: **A** (no runtime code change), with explicit diagnostics and manual verification instructions.

---

## 12. Minimal Repair Strategy (Planned before implementation — implemented as documented in §17)

### 12.1 Source change 1 — `manifest.json`

- In the second content-script entry (isolated world), **remove only** `"run_at": "document_start"` (line 27), restoring default document timing as in HEAD.
- Keep both resolver entries, keep `lib/overlay-geometry.js`, keep `lib/media-identity-resolver.js` in both MAIN and isolated entries, keep all matches/permissions/world fields unchanged.
- Expected effect: resolver available in both worlds; no duplication of resolver code; identity resolution and page extractor both retain full resolver helpers.

### 12.2 Source change 2 — `content.js` shadow CSS + hover state

Planned exact edits:
1. `OVERLAY_STYLE_TEXT` (lines 964–968): change selector
   `.mc-action:hover:not(:disabled)` → `.mc-action:hover:not(:disabled), .mc-action.is-hover:not(:disabled)` keeping same declaration block.
2. Add helper functions near overlay hit-testing:
   - `clearOverlayHover()` removes `is-hover` from both overlay buttons.
   - `updateOverlayHoverAtPoint(x, y)` returns/clears hover when overlay not visible/buttons missing; otherwise calls `resolveOverlayActionAtPoint(x, y)` and toggles `is-hover` on collect/download accordingly.
3. In document mousemove handler (line 2583), call `updateOverlayHoverAtPoint(e.clientX, e.clientY)` after pointer-tracking/throttle check so hover state tracks real pointer position even under local covering layers.
4. Clear hover state in `hideVideoOverlay()`, document `mouseleave` handler, scroll handler, resize handler (prevents stale highlight when overlay hides/moves/leaves).
5. **Do not change:** overlay host z-index (`LOCAL_Z_INDEX`), pointer-events, shadow DOM structure, capture-phase click/pointer handlers, `resolveOverlayActionAtPoint`, `isLocalMediaOccluder`, drag code, identity resolution, download code, gallery/background logic.

### 12.3 Test additions (planned)

1. Convert the verified temporary real unpacked-extension prototype into `tests/extension-e2e-tests.js` (real Edge unpacked extension, synthetic HTTPS fixtures mapped to `instagram.com`/`facebook.com`):
   - isolated world resolver/DOM/geometry presence on IG + FB;
   - isolated-to-MAIN extractor bridge roundtrip;
   - real Collect/Download clicks, no resolver error, background storage updated, covering anchor not navigated;
   - hover class + computed highlight under covering layer, clearing on leave, suppressed under fixed header, header receives click and no action;
   - real native drag via CDP interception: draggable mark, drop container, drag-active, highest variant + Instagram metadata stored, no navigation;
   - FB overlay click/hover real path.
2. Add a fast Node guard test (planned `tests/manifest-injection.test.js` or within existing test file) asserting manifest contract:
   - both content-script entries include `lib/media-identity-resolver.js` (full resolver in both worlds);
   - isolated entry does not specify `run_at: "document_start"` while MAIN entry does (prevents reintroducing same-batch duplicate path dedupe);
   - overlay geometry listed in isolated entry.
3. Keep all prior tests and run full regression set.

### 12.4 Documentation (planned)

- Keep this document updated with Phase 3–6 outcomes: exact modified files/functions, test command outputs/results, feature preservation matrix updates, partially tested areas, limitations, remaining external checks.
- Optionally add new test command to README testing table (minimal docs consistency) if appropriate after verification.

---

## 13. Test Coverage Gaps (before repairs)

| Gap | Why it mattered | Planned coverage |
|---|---|---|
| No real unpacked-extension test inspecting isolated vs MAIN world globals | Page-injected tests run `content.js` in MAIN world where resolver exists, masking RC-1 | New `tests/extension-e2e-tests.js` world check + manifest guard test |
| No hover computed-style / pointer hit-test assertion | Existing click tests bypassed CSS hover and mock chrome; missing RC-2 | Real hover checks (`is-hover`, computed color/border/background, clear, fixed header) |
| No real background/storage path for overlay clicks | Mock `chrome.runtime` returned success regardless of resolver absence | Real storage check in e2e |
| Real extension drag only synthetic pointer/native events previously | Needed proof drag still works in isolated world and with overlay listeners | Real Edge native drag with `Input.setInterceptDrags` + drag events + storage/metadata check |
| Chrome vs Edge and live logged-in IG/FB | Edge used because Chrome absent; fixtures synthetic | External/manual checks documented; cannot mark live verified |
| User-profile download settings/policies/other extensions | Clean profile cannot reveal user environment conflicts | Manual checklist + diagnostics inspection |
| Touch/pen drag, live lazy-loaded carousel recycling | Pointer fallback / touch disabled by design; fixture simulates lazy slide | Existing synthetic tests; live manual check remains |
| ZIP/master playlist live network mux | Existing tests synthetic/unit | Out of scope minimal fixes; preserve existing tests |

---

## 14. Feature Preservation Matrix

| Feature | Implementation location | Automated verification | Preservation requirement | Status before repair | Final status (after repair) |
|---|---|---|---|---|---|
| Identity resolver architecture + thresholds/conflict rules | `lib/media-identity-resolver.js`, `content.js` `resolveAndCollectVideo` | `tests/media-identity-resolver.test.js` (28), `tests/background.test.js`, `tests/extractor-test.js` integration, real e2e identity checks | Must not weaken validation/conflict thresholds or bypass resolver | Baseline pass; e2e pending | `COMPLETED` — 28 resolver tests + extractor integration pass; real extension resolves IG `111111` and FB `222222`; resolver source untouched |
| Dual-world resolver availability | `manifest.json` both entries | `tests/manifest-injection.test.js` (4), real extension worlds check | Must exist in both MAIN (`page-extractor`) and isolated (`content.js`) worlds | **Broken** (isolated missing) | `COMPLETED` — both worlds `typeof resolver === "object"` on IG/FB; isolated entry back at default timing |
| Centralized download service | `lib/download-service.js`, `lib/download-paths.js`, `gallery.js` dispatch | `download-service.test.js` (6), `download-runtime.test.js` (22), `download-lifecycle.test.js` (18), source audit | Single implementation, `saveAs:false`, `uniquify`, validated `Media Collector/{Images,Videos,Archives}` | Baseline pass | `COMPLETED` — clean-profile runtime actual `DownloadItem.filename` under `DownloadsTest\Media Collector\{Images,Videos,Archives}\`; downloader untouched in this phase |
| Download states/lifecycle/diagnostics | `lib/download-state.js`, `background.js` listeners, `gallery.js` | `download-state.test.js` (16), `download-lifecycle.test.js` (18), `gallery-contract.test.js` (6) | States only confirm on browser complete; pinned diagnostics; no state bypass | Baseline pass | `COMPLETED` — all pass; download code untouched in this phase |
| ZIP filtering/filename/path | `gallery.js` `buildAndDownloadZip`, `lib/download-paths.js` `buildZipFilename` | `download-service.test.js` (6), `gallery-contract.test.js` (6), `download-runtime.test.js` (22, archive path) | Filter selection, archive path `Media Collector/Archives`, no path traversal | Baseline pass | `COMPLETED` — ZIP selection/state commit/archive path tests + real runtime archive download pass |
| Local overlay positioning/stacking | `lib/overlay-geometry.js`, `content.js` ensure/show/update/hide | `overlay-geometry.test.js` (6), `cdp-run overlay-dom-test.html` (12), `instagram-browser-tests.js` (29), real e2e | Local host parent, `z-index:3`, fixed headers occlude | Baseline pass | `COMPLETED` — local host in `#shell`/`#fbShell`, z-index 3, fixed-header occlusion verified in real extension |
| Overlay click hit-testing / local occluders / fixed header precedence | `content.js` `resolveOverlayActionAtPoint`, `isLocalMediaOccluder`, capture listeners | `instagram-browser-tests.js` (29), `facebook-browser-tests.js` (16), real e2e (29) | Click works through local click layer, blocked by fixed header, no site handler leak | Baseline pass (except resolver error on real extension click) | `COMPLETED` — real Collect/Download clicks store video + trigger download pipeline; fixed-header click reaches header and does not trigger action; covering anchor not navigated |
| Hover visual feedback | `content.js` shadow CSS + `updateOverlayHoverAtPoint`/`clearOverlayHover` | `overlay-geometry.test.js` static guards, real e2e computed styles | Highlight on hover over buttons even under local layer; clear on leave; not under fixed header | **Broken** | `COMPLETED` — computed `rgb(251, 191, 36)` / border `rgba(217,119,6,0.7)` under covering `#layer`; highlight moves Collect→Download; clears on leave; suppressed under fixed header |
| Facebook homepage/Reel fixes | `content.js` overlay/FB adapters, `page-extractor.js` FB extractor, `background.js` | `facebook-browser-tests.js` (16), `facebook-reels-resolver.test.js` (5), `extractor-test.js`, real e2e FB checks | Keep FB overlay clicks/local layers/reel identity | Baseline pass; e2e FB pending | `COMPLETED` — all FB fixtures plus real-extension FB resolver, hover highlight, Collect click storing identity `222222` |
| Gallery preview/scaling/ZIP | `gallery.js`, `gallery.html` | `gallery-contract.test.js` (6) | Preserve preview/lightbox/ZIP behavior | Baseline pass (not modified) | `COMPLETED` — gallery contract passes; gallery files untouched in this phase |
| Instagram carousel drag + metadata/dedupe | `content.js` drag section, `background.js` addImage | `instagram-browser-tests.js` (29), real extension drag checks | Preserve native + pointer fallback, highest variant, post/slide metadata, duplicate prevention, avatar exclusion | Baseline pass; real e2e pending | `COMPLETED` — 29 fixture checks pass; real-extension native drag stores `pic-1080.jpg`, `platform:"instagram"`, `postId:"POST123"`, `slideIndex:0`, `slideCount:1`, no navigation; overlay clicks do not break drag |
| Legacy image drag/Max Quality/ZIP | `content.js` `extractAllVariants`, drag, `gallery.js` | `media-utils.test.js` (11), generic drag inside `instagram-browser-tests.js`, real extension drag | Preserve old v1.2 features | Baseline pass | `COMPLETED` — generic drag regression checks pass; real extension chose highest srcset variant; media/utils untouched |
| Context menu capture / popup | `content.js` `onMessage`, `background.js`, `popup.js` | `background.test.js` | Preserve | Baseline pass (not modified) | `COMPLETED` — background tests pass; files untouched in this phase |
| Stream pipeline / mux / DASH/HLS | `lib/stream-pipeline.js`, `lib/media-utils.js`, `gallery.js`, `lib/mediabunny.cjs` | `media-utils.test.js` (11), `cdp-run mux-test.html` (17) | Preserve | Baseline pass (not modified) | `COMPLETED` — media-utils + mux/pipeline checks pass; files untouched in this phase |
| Live-platform and real Chrome user-profile verification | external | manual §15.4 | Verify on real accounts/profile | Not verified | `PARTIAL` / `BLOCKED` — see §16, §17.6 |

---

## 15. Regression Test Plan

### 15.1 Fast Node suites

```powershell
node tests/media-utils.test.js
node tests/media-identity-resolver.test.js
node tests/background.test.js
node tests/extractor-test.js
node tests/download-state.test.js
node tests/download-lifecycle.test.js
node tests/download-service.test.js
node tests/overlay-geometry.test.js
node tests/gallery-contract.test.js
node tests/facebook-reels-resolver.test.js
node tests/manifest-injection.test.js
```

### 15.2 Browser fixtures (Edge headless, page-injected baseline suites)

```powershell
node tests/instagram-browser-tests.js
node tests/facebook-browser-tests.js
node tests/cdp-run.js tests/overlay-dom-test.html 3500
node tests/cdp-run.js tests/identity-dom-test.html 4000
node tests/cdp-run.js tests/mux-test.html 15000
```

### 15.3 Real unpacked-extension tests

```powershell
node tests/download-runtime.test.js
node tests/extension-e2e-tests.js
```

- `download-runtime.test.js` proves real `chrome.downloads.download` options/DownloadItem path in clean Edge profile.
- `extension-e2e-tests.js` (new) proves real isolated-world resolver, extractor bridge, hover visual feedback, fixed-header occlusion, real Collect/Download clicks, real native drag-and-drop with metadata, and Facebook overlay.

### 15.4 Manual Chrome-profile checks (external / cannot be automated here)

1. Load unpacked extension fresh in the real browser profile (reload extension on `chrome://extensions` after deployment so stale content scripts/service worker are replaced).
2. Open `chrome://extensions`, check no duplicate/older Media Collector/Image Collector copies enabled; disable other download-manager extensions temporarily and retry a download.
3. Check `chrome://settings/downloads`:
   - Default download location.
   - "Ask where to save each file before downloading" toggle.
4. Check `chrome://policy` for download directory/restriction policies.
5. Trigger download from gallery (image/video/ZIP). Confirm on-disk path under `<default download dir>\Media Collector\{Images,Videos,Archives}\...` and no Save As chooser when `saveAs:false` applies.
6. If wrong path/dialog persists, inspect `chrome.storage.local.downloadDiagnostics` on extension page/service worker console to see `requestedOptions` (filename, `saveAs:false`, conflictAction) vs `actualFilename`; check Downloads page (`chrome://downloads`) for "Show in folder".
7. Logged-in Instagram/Facebook: hover video overlay, hover Collect/Download (highlight), click both, verify gallery entry/download; carousel image drag from active and lazy slides; verify metadata/dedupe.
8. Slim/current Chrome (Google Chrome) if available; Edge tests are proxy because Chrome not installed here.

---

## 16. Unknowns and External / Live Testing Requirements

### Unknowns / cannot verify in this environment

- Live logged-in Instagram/Facebook markup, AB tests, moving code, real hover overlays, lazy carousel DOM recycling.
- Real Google Chrome behavior (Chrome not installed; verified with Microsoft Edge 159.0.4402.78, same Chromium download/content-script engine family but not identical build).
- User's actual Chrome/Edge profile download location, policy, other extensions (download managers hooking `onDeterminingFilename`), stale extension installation, or browser UI Save As behavior with their settings.
- Native drag behavior on macOS/Linux/HiDPI/touch devices; pointer fallback touch behavior is intentionally disabled for touch in code.
- Real network media downloads/muxing against live platform CDN URLs (signed/expiring URLs, cookies, CORS).
- Whether real site's transparent layers sometimes render with different stacking contexts where `isLocalMediaOccluder` coverage heuristics behave differently.

### Required external/manual verification before marking live-verified

- Run manual checks in §15.4 on the user's actual browser profile and report diagnostics if downloads still misbehave.
- Live Instagram/Facebook overlay & drag check with extension reloaded from current files.
- Confirm no other extension/policy intercepts downloads.

### Final external verification status

- A: `COMPLETED` in repository and verified in a real unpacked Edge extension with synthetic HTTPS fixtures mapped to instagram.com/facebook.com; live logged-in Chrome profile verification remains external (`PARTIAL`).
- B: `COMPLETED` in repository — hover highlight, Collect/Download clicks, and fixed-header suppression verified in real unpacked Edge; live Instagram remains external (`PARTIAL`).
- C: `COMPLETED` preserved — real unpacked Edge native drag verified; live Instagram and touch/macOS remain external (`PARTIAL`).
- D: `COMPLETED` audit/no repository defect + clean-profile runtime proof; user's actual Chrome profile `BLOCKED` on external settings/policy/other-extension checks.
- E: `COMPLETED` — full regression suite re-run with zero failures; see §17.3.

---

## 17. Phase 3–6 Implementation Results

**Phase status:** Phase 3 repairs and regression tests implemented; Phase 4 full regression suite passed; Phase 5 feature preservation matrix verified; Phase 6 documentation/report completed.

### 17.1 Implementation decisions and exact changes

| Change | File | Exact location / function | Decision and rationale |
|---|---|---|---|
| RC-1 resolver loading fix | `manifest.json` | Isolated content-script entry (lines 23–27): removed `"run_at": "document_start"` | Restores default `document_idle` for the isolated entry. MAIN entry still runs at `document_start`; resolver file remains listed exactly once in each entry (`lib/media-identity-resolver.js`) so both worlds get the full resolver without code duplication or weaker fallback behavior in `page-extractor.js`. Matches HEAD timing. |
| RC-2 hover CSS | `content.js` | `OVERLAY_STYLE_TEXT` lines 964–968: `.mc-action:hover:not(:disabled), .mc-action.is-hover:not(:disabled)` | Adds JS-driven hover class sharing the existing hover declaration block. Overlay host stays at local `z-index: 3`; no stacking or pointer-events change. |
| RC-2 hover helpers | `content.js` | Added `clearOverlayHover()` and `updateOverlayHoverAtPoint(x, y)` next to `resolveOverlayActionAtPoint()` / `isOverlayPointerEvent()` | Reuses the existing geometric hit-test (`resolveOverlayActionAtPoint`) so hover honors local media occluders but rejects fixed/sticky page chrome. Toggles `is-hover` only on the matching Collect/Download button. |
| RC-2 hover lifecycle | `content.js` | `mousemove` handler calls `updateOverlayHoverAtPoint(e.clientX, e.clientY)` after `collector.updatePointer(e)`; `hideVideoOverlay()` calls `clearOverlayHover()`; `mouseleave`, `scroll`, and `resize` handlers call `clearOverlayHover()` | Prevents stale highlight after the overlay hides/moves or the pointer leaves the page; scroll/resize reposition still runs unchanged. |
| Faster manifest guard | `tests/manifest-injection.test.js` | New file, 4 tests | Locks resolver presence in both entries (exactly once each), MAIN `document_start`, isolated timing not `document_start`, and isolated DOM/geometry/content/CSS entries. |
| Real extension regression suite | `tests/extension-e2e-tests.js` | New file, 29 checks | Loads actual unpacked repo extension in Edge with temporary profile; HTTPS fixtures mapped to `instagram.com`/`facebook.com` using an embedded self-signed test cert (HSTS-preloaded domains require HTTPS). Verifies worlds, bridge, hover computed styles, fixed-header behavior, real clicks → background storage, and native drag → variant/metadata storage. |
| Overlay static guard | `tests/overlay-geometry.test.js` | Extended content implementation test | Asserts `.mc-action.is-hover:not(:disabled)`, `updateOverlayHoverAtPoint`, `clearOverlayHover`, and mousemove call remain present. |
| README consistency | `README.md` | Hover behavior description; test file list; test commands and table | Documents geometry-driven hover and new test commands. |
| Temp cleanup | `tests/tmp-*.js` | Removed 6 temporary diagnostic/prototype scripts (`tmp-apply-hover.js`, `tmp-diag.js`, `tmp-download-prompt.js`, `tmp-ext-e2e.js`, `tmp-variant-runner.js`, `tmp-world-check.js`) | Temporary investigation scripts converted into permanent tests or documented experiments; removed before completion. |

### 17.2 Deliberately unchanged (scope protection)

- `lib/media-identity-resolver.js`: untouched — thresholds, scoring, validation, conflict rules, selection snapshots remain exact.
- `lib/media-identity-dom.js`, `lib/overlay-geometry.js`, `lib/download-state.js`, `lib/download-paths.js`, `lib/download-service.js`: untouched in this repair phase.
- `background.js`, `gallery.js`, `gallery.html`, `style.css`, `page-extractor.js`: untouched in this repair phase.
- No resolver duplication or removal from MAIN entry; no removal of Instagram drag code; no z-index raise; no pointer-events hacks; no download `onDeterminingFilename` override; no `saveAs` change; no changes to unrelated UI/architecture.
- No git reset/revert/commit performed; all prior uncommitted stabilization work remains in the working tree and the repairs are additive on top of it.

### 17.3 Test results after repairs

| Suite | Command | Result |
|---|---|---|
| Media utils | `node tests/media-utils.test.js` | **11 passed**, 0 failed |
| Identity resolver | `node tests/media-identity-resolver.test.js` | **28 passed**, 0 failed |
| Background | `node tests/background.test.js` | **passed** (exit 0) |
| Platform extractors + integration | `node tests/extractor-test.js` | **all passed**, FAILURES=0 for every platform + integration |
| Download state/path | `node tests/download-state.test.js` | **16 passed**, 0 failed |
| Download lifecycle | `node tests/download-lifecycle.test.js` | **18 passed**, 0 failed |
| Download service audit | `node tests/download-service.test.js` | **6 passed**, 0 failed |
| Manifest injection guard (new) | `node tests/manifest-injection.test.js` | **4 passed**, 0 failed |
| Overlay geometry / static guards | `node tests/overlay-geometry.test.js` | **6 passed**, 0 failed |
| Gallery contract | `node tests/gallery-contract.test.js` | **6 passed**, 0 failed |
| Facebook Reels resolver | `node tests/facebook-reels-resolver.test.js` | **5 passed**, 0 failed |
| Instagram browser fixtures (page-injected) | `node tests/instagram-browser-tests.js` | **29 passed**, 0 failed |
| Facebook browser fixtures (page-injected) | `node tests/facebook-browser-tests.js` | **16 passed**, 0 failed |
| Overlay DOM (CDP) | `node tests/cdp-run.js tests/overlay-dom-test.html 3500` | **12 PASS**, FAILURES=0 |
| Identity DOM (CDP) | `node tests/cdp-run.js tests/identity-dom-test.html 4000` | **20 PASS**, FAILURES=0 |
| Stream mux/pipeline (CDP) | `node tests/cdp-run.js tests/mux-test.html 15000` | **17 PASS**, FAILURES=0 |
| Real download runtime (unpacked Edge) | `node tests/download-runtime.test.js` | **22 passed**, 0 failed |
| Real extension e2e (unpacked Edge, new) | `node tests/extension-e2e-tests.js` | **29 passed**, 0 failed |

Key actual runtime evidence retained in outputs:

- Real download runtime actual `DownloadItem.filename` values:
  - `...\mc-dl-runtime-...\DownloadsTest\Media Collector\Images\runtime.test_..._img1.jpg`
  - `...\mc-dl-runtime-...\DownloadsTest\Media Collector\Videos\runtime_..._vid1.mp4`
  - `...\mc-dl-runtime-...\DownloadsTest\Media Collector\Archives\MediaCollector_2027-01-01_04-46.zip`
- Real extension e2e: isolated and MAIN worlds both report resolver `object`; IG extractor bridge matched `111111`; real IG/FB Collect stored video with matching identity; Download click reached autoDownload pipeline; hover highlight applied under covering layer and cleared; fixed header blocked hover/action; native drag stored highest variant + metadata.

**Regression-detection proof:** Running the new `tests/extension-e2e-tests.js` against a temporary copy with the isolated `run_at: "document_start"` reintroduced and the mousemove hover hook disabled produced **10 failures** reproducing the exact original symptoms, while **19 checks (including all drag checks) passed**:

- `IG isolated world loads identity resolver, DOM and overlay modules :: {"resolver":"undefined","dom":"object","overlay":"object"}`
- `FB isolated world loads identity resolver module :: {"resolver":"undefined","dom":"object"}`
- Collect/Download click checks failed with `{"text":"Identity resolver module not loaded","cls":"visible error"}` and no stored item
- Hover checks reported default colors `rgb(244, 244, 246)` / `rgba(8, 9, 12, 0.76)` / `rgba(255, 255, 255, 0.16)` and no `is-hover` class
- Drag checks continued to pass, proving overlay/drag preservation is tested independently.

### 17.4 Old and new features verified

- **Old v1.2 image drag/Max Quality/ZIP:** generic drag regression tests pass; real extension drag picks highest srcset variant (`pic-1080.jpg`); ZIP path/state tests pass.
- **Instagram overlay + drag:** 29 page-injected browser checks + 29 real-extension e2e checks pass. Overlays mount locally, click works through covering layer, fixed headers take precedence, drag remains functional with metadata and no navigation.
- **Facebook homepage/Reels:** 16 page-injected browser checks + 5 Reels resolver checks + real-extension FB hover/click checks pass; identity resolves to `222222`.
- **Identity resolution architecture:** resolver module tests (28), background conflict/pinned checks, extractor integration tests, and real-extension resolved clicks all pass; no resolver logic modified.
- **Download service/states/lifecycle/ZIP:** service audit (6), state/path (16), lifecycle (18), gallery contract (6), runtime real download (22) all pass; centralized service remains the only `chrome.downloads.download` path.
- **Gallery preview/scaling/ZIP:** gallery contract (6) passes; gallery files untouched.
- **Stream pipeline/mux:** media-utils (11) + mux CDP (17) pass; files untouched.
- **Hover visual feedback (new fix):** geometry-driven highlight verified in real extension for both Instagram and Facebook under covering click layers, moving between Collect/Download, clearing on leave, and suppressed under fixed headers.

### 17.5 Regressions fixed / verified

1. **Fixed — resolver missing in isolated world (A):** manifest isolated entry restored to default timing; real extension confirms resolver present in both worlds and background storage updated on click.
2. **Fixed — hover/highlight feedback (B):** JS geometry-driven `is-hover` state + CSS selector; verified computed style changes despite covering site layer.
3. **Fixed — click error on Collect/Download (B):** downstream of resolver fix; real clicks resolve identity, store items, trigger autoDownload, do not show resolver error, do not navigate covering anchor.
4. **Verified preserved — Instagram drag-and-drop (C):** pointerdown sets draggable, native drag shows drop container and `drag-active`, drop stores highest variant + Instagram metadata, no navigation; baseline and fixed code both pass drag checks.
5. **Investigated, no repository code change — downloads (D):** runtime clean-profile downloads honor `Media Collector/{Images,Videos,Archives}` with `saveAs:false`; foreign `onDeterminingFilename` listener demonstrated as a concrete root-placement override mechanism; user profile remains external/manual.
6. **Verified — cross-feature regressions (E):** all existing + new automated suites pass with zero failures.

### 17.6 Partially tested features and limitations

- `PARTIAL` — **Live logged-in Instagram/Facebook**: verified with synthetic HTTPS fixtures mapped to the real domains in an actual unpacked Edge extension, but not against live logged-in accounts or live changing markup.
- `PARTIAL` — **Real Google Chrome**: Chrome is not installed in this environment; Microsoft Edge 159.0.4402.78 (Chromium family) was used for all real-extension tests.
- `BLOCKED` — **User's Chrome profile download outcome**: clean temporary profile works; actual user profile settings, enterprise policy, other extensions, stale loaded extension copy, and Save As UI behavior cannot be inspected from here.
- `PARTIAL` — **Pointer fallback / touch / macOS / Linux / HiDPI**: native drag verified in headless Edge on Windows; pointer fallback verified by existing synthetic fixtures; touch is intentionally excluded by content script design.
- `PARTIAL` — **Live CDN network downloads/muxing**: stream/mux tests use local synthetic media; signed/expiring live platform URLs, cookies/CORS remain live-manual.
- **Automated tests vs live browser:** all browser tests are headless Edge with synthetic fixtures; they do not constitute live-platform verification.

### 17.7 Remaining issues

1. **User-profile download location / Save As (D):** not reproducible in a clean profile and no repository defect found. The user must verify `chrome://extensions`, `chrome://settings/downloads`, `chrome://policy`, disable other download-manager extensions temporarily, reload the unpacked extension, and inspect `chrome.storage.local.downloadDiagnostics` for requested options vs actual filename. The extension does not register `onDeterminingFilename` and cannot override browser/profile policy or another extension's override.
2. **Live Instagram/Facebook markup drift:** real sites may change DOM/classes/click-layer stacking; manual live check remains required.
3. **Google Chrome not run:** Edge 159 is a proxy; if exact Chrome behavior is required, run the same tests/checks in Chrome on a machine where it is installed.
4. **Temporary test artifacts:** none left in `tests/` (`tmp-*.js` removed); `tests/` remains gitignored per repo `.gitignore`.

### 17.8 Final status summary

| Requirement | Status | Evidence / remaining action |
|---|---|---|
| A — Resolver available in Facebook/Instagram overlay actions | `COMPLETED` | Manifest timing restored; real unpacked Edge shows resolver in both worlds; collect/download clicks resolve identity; 4 manifest guard tests + 29 e2e checks |
| B — Instagram hover overlay Collect/Download hover highlight | `COMPLETED` | Geometry-driven `is-hover` + CSS; computed styles verified under covering layer; highlight swaps buttons and clears; fixed-header suppressed |
| B — Click errors on Collect/Download | `COMPLETED` | Real clicks no longer show `Identity resolver module not loaded`; items stored in real `chrome.storage.local`; Download reaches autoDownload |
| C — Preserve Instagram image drag-and-drop / no interference | `COMPLETED` | 29 page-injected IG checks + real unpacked Edge native drag (highest variant + post/slide metadata); no navigation |
| D — Downloads root / Save As investigation | `COMPLETED` (code audit/runtime) / `BLOCKED` (user profile) | Clean-profile runtime actual paths under `Media Collector/...`; external `onDeterminingFilename` override reproduced; user profile checks required |
| E — Cross-feature stability / regressions | `COMPLETED` | All Node, CDP/browser, real-extension runtime and new e2e suites pass with zero failures |
| Live logged-in Instagram/Facebook validation | `PARTIAL` | Synthetic-domain real-extension fixtures pass; live accounts unavailable here — manual checklist §15.4 |
| Real Google Chrome verification | `BLOCKED` | Chrome not installed; Edge 159 used as Chromium proxy |
| Scope creep / unrelated UI or architecture changes | `NOT IMPLEMENTED` | Intentionally avoided; only minimal repairs + tests + docs |

### 17.9 Exact remaining commands and manual Chrome-profile checks

**Re-run all automated tests (PowerShell, from repository root):**

```powershell
node tests/media-utils.test.js
node tests/media-identity-resolver.test.js
node tests/background.test.js
node tests/extractor-test.js
node tests/download-state.test.js
node tests/download-lifecycle.test.js
node tests/download-service.test.js
node tests/overlay-geometry.test.js
node tests/gallery-contract.test.js
node tests/facebook-reels-resolver.test.js
node tests/manifest-injection.test.js
node tests/instagram-browser-tests.js
node tests/facebook-browser-tests.js
node tests/cdp-run.js tests/overlay-dom-test.html 3500
node tests/cdp-run.js tests/identity-dom-test.html 4000
node tests/cdp-run.js tests/mux-test.html 15000
node tests/download-runtime.test.js
node tests/extension-e2e-tests.js
```

**Manual Chrome-profile checks (external; cannot be automated here):**

1. Open the relevant Chrome pages:
   ```powershell
   Start-Process chrome "chrome://extensions/"
   Start-Process chrome "chrome://settings/downloads"
   Start-Process chrome "chrome://policy"
   Start-Process chrome "chrome://downloads"
   ```
2. On `chrome://extensions` (Developer mode): reload the unpacked `Media Collector` / `Image Collector` extension from `D:\Projects\Extentions\Media-Collector`; confirm no duplicate/older copy is enabled; temporarily disable download-manager extensions.
3. On `chrome://settings/downloads`: note the default download location and whether "Ask where to save each file before downloading" is on. On `chrome://policy`: check for download-directory/restriction policies.
4. Trigger an image download, video download, and ZIP download from the gallery in the real profile. Confirm files land under `<default download directory>\Media Collector\Images\...`, `...\Videos\...`, `...\Archives\...`.
5. If files still land in the Downloads root or a Save As dialog appears, inspect the extension's download diagnostics. On the service worker DevTools console (or gallery DevTools console) run:
   ```js
   chrome.storage.local.get(['downloadDiagnostics'], (r) => console.log(JSON.stringify(r.downloadDiagnostics, null, 2)));
   ```
   Compare `requestedOptions` (`filename`, `saveAs:false`, `conflictAction:"uniquify"`) with `actualFilename`, and check `chrome://downloads` → "Show in folder" for the real location. If `actualFilename` differs from intended while requested options are correct, another extension/policy/profile setting overrode the download.
6. Live Instagram/Facebook (logged-in): reload the extension, refresh the site, hover a video to show overlay, move pointer over Collect/Download and confirm the amber highlight, click Collect and Download, verify gallery entry/state/download, and test image drag from active and lazy carousel slides including metadata/dedupe.
7. Google Chrome: if Chrome is available, load the unpacked extension there and run the test suite commands above (Edge was used here because Chrome is not installed).

---

## 18. Follow-up Issues 1–3 — Investigation, Implementation, and Verification

**Scope:** Three remaining user-reported issues were investigated after the Phase 1–6 repairs:

1. **Downloads** — files still landing in the Downloads root / Save As behavior, plus download failure handling audit.
2. **Instagram home-feed overlay** — buttons overlapping native header avatar/username/three-dot menu; unsafe placement on narrow cards/viewports; pointer/hover/click interference.
3. **Gallery item cards** — inconsistent layout, crowded/overflowing information, unclear hierarchy, and fragile quality-dropdown placement.

All changes remain **uncommitted** in the working tree. No existing user work was reset, reverted, or overwritten. `tests/` remains gitignored.

### 18.1 Issue 1 — Download directory / Save As follow-up (`COMPLETED` in repository, `BLOCKED` for user profile)

#### Investigation and root cause

- Every image/video/archive entry point was traced again: gallery direct image/video downloads, hover Download (`autoDownload`), retries, ZIP archives, muxed/pipeline videos, and two-file fallback. **Only `lib/download-service.js` calls `chrome.downloads.download`** (verified by `tests/download-service.test.js` source audit and runtime test). Options remain `saveAs: false`, `conflictAction: "uniquify"`, with validated relative paths `Media Collector/{Images,Videos,Archives}/<sanitized filename>`.
- Container-level checks and returned IDs vs. `DownloadItem.filename` resolution are inspected in `downloadDiagnostics`; real clean-profile Edge downloads land in the correct `Media Collector/...` folders for image, video, and archive test cases (actual paths recorded in §17.3 and re-verified in §18.5).
- The previously proven external override mechanism remains the only explanation for root-placement with a UUID filename: a foreign `chrome.downloads.onDeterminingFilename` listener calling `suggest()` with no filename moves the download to the default Downloads root. The extension registers **no** `onDeterminingFilename` listener and cannot override browser settings, enterprise policy, or another extension. No workaround overriding Chrome filename determination was added.
- **Code defect found and fixed:** In `gallery.js` `performClaimedDownload()`, the image branch ignored the boolean result of `registerItemDownload(item, downloadId)`. If registration failed after the browser returned a download id, the item stayed in `Downloading` instead of failing closed. The video branch already handled this by calling `markItemDownloadFailed(item, 'download_registration_failed')` and toasting; the image branch now does the same, matching the video branch. The item remains retryable and is never marked `Downloaded` before browser-confirmed completion.

#### Files/functions changed

| Change | File | Location / function | Rationale |
|---|---|---|---|
| Image registration failure fail-closed | `gallery.js` | `performClaimedDownload()` image branch (`if (!ok) { await markItemDownloadFailed(item, 'download_registration_failed'); showToast(...); return; }`) | Matches video branch; prevents a dispatch/registration failure from leaving `Downloading` or later falsely appearing complete. No change to lifecycle semantics, paths, service call, or single download implementation. |
| Regression guard | `tests/gallery-contract.test.js` | `gallery marks items failed when download registration fails after dispatch` | Asserts exactly two `markItemDownloadFailed(item, 'download_registration_failed')` branches (video + image), two `registerItemDownload` result checks, and `if (!ok)` handling. |
| Unchanged scope protection | `lib/download-service.js`, `lib/download-paths.js`, `lib/download-state.js`, `background.js` | — | Centralized service/path/state/lifecycle untouched for this issue; no second download path, no `onDeterminingFilename`, no `saveAs` change, no weakened completion tracking. |

#### Tests and results (Issue 1)

- `node tests/download-state.test.js` — **16 passed, 0 failed** (states/migration/transitions/ZIP selection/path/filename rules).
- `node tests/download-lifecycle.test.js` — **18 passed, 0 failed** (completion, cancellation/interruption → Failed + retry, duplicate prevention, ZIP, SW restart, diagnostics).
- `node tests/download-service.test.js` — **6 passed, 0 failed** (single centralized `chrome.downloads.download` caller; `saveAs:false`/`uniquify`; path safety; redacted diagnostics).
- `node tests/download-runtime.test.js` — **22 passed, 0 failed** in real unpacked Edge with clean temp profile:
  - Image: `...\DownloadsTest\Media Collector\Images\runtime.test_20270101-055035_img1.jpg`
  - Video: `...\DownloadsTest\Media Collector\Videos\runtime_20270101-055036_vid1.mp4`
  - Archive: `...\DownloadsTest\Media Collector\Archives\MediaCollector_2027-01-01_05-50.zip`
  - Returned download ids, `DownloadItem.filename`, on-disk files, runtime options (`saveAs:false`, `conflictAction:'uniquify'`, intended relative filename), and diagnostics (redacted URL) all verified.
- `node tests/gallery-contract.test.js` — **9 passed, 0 failed**, including the new registration-failure guard.
- `node tests/extension-e2e-tests.js` (download path from hover Download) — passed as part of 41 checks.

#### Environment-dependent limitation

User-profile download location / Save As remains **`BLOCKED`** externally: actual Chrome/Edge profile settings, enterprise policy, other download-manager extensions, and stale unpacked copies cannot be inspected from this environment. Manual checks are listed in §17.9 and §15.4; inspect `chrome.storage.local.downloadDiagnostics` to compare `requestedOptions` (`filename`, `saveAs:false`, `conflictAction:"uniquify"`) with `actualFilename`.

**Issue 1 status:** `COMPLETED` for repository audit, single-service routing, fail-closed image registration fix, and clean-profile runtime verification; `BLOCKED` for verification inside the user's specific browser profile.

---

### 18.2 Issue 2 — Instagram overlay native header protection and safe placement (`COMPLETED` repository + real unpacked-Edge fixtures; `PARTIAL` live logged-in Instagram/Facebook)

#### Root causes

- The overlay toolbar was positioned at a fixed corner inside the video host without awareness of protected native controls. When an Instagram feed card's native header row (avatar, username, three-dot menu, native actions) floats over the video area or shares the post scope, the toolbar could cover those controls.
- The toolbar/host did not clearly separate pointer transparency from the actual Collect/Download buttons, and overlay hit resolution used a small padded button tolerance (`±1px`) rather than exact interactive button geometry.
- On narrow videos (e.g. 150px wide cards), the natural horizontal button row could overflow the video/container bounds.
- Native header controls that are plain sibling rows (not semantic `<header>` elements) need explicit geometric promotion/detection to be protected reliably; overlaid headers covering a large portion of the video must still be recognized as protected, while the site's full-surface transparent media click layer must not be treated as a protected header/control (that would block the overlay itself).

#### Selected implementation

| Change | File | Exact location / function | Decision and rationale |
|---|---|---|---|
| Geometry helpers | `lib/overlay-geometry.js` | New `overlapArea`, `pointInRect`, `placeOverlayToolbar` | Pure geometry for overlap tests and candidate scoring inside video bounds. Evaluates horizontal and vertical toolbar sizes over top-right/top-left/bottom-right/bottom-left/middle-left/middle-right/top-center/bottom-center candidates clamped to the video; ranks by fitting inside video, avoiding protected obstacles, then minimal overlap. Returns orientation, candidate, local left/top, width/height, `fits`, `overlapArea`, `overlapsProtected`. Prefers horizontal on ties; picks vertical when horizontal cannot fit or would overlap protected controls. |
| Protected native regions | `content.js` | `OVERLAY_PROTECTED_CONTROL_SELECTOR`, `OVERLAY_PROTECTED_LABEL_RE`, `findOverlayPostScope`, `collectProtectedNativeRegions`, `getProtectedNativeRegions`, `isElementProtectedNativeControl`, `isPointProtectedByNativeControl`, `invalidateOverlayProtectedCache` | Scoped to the video's post/article/dialog context. Detects `<header>`/`[role=banner]`, native interactive controls (`button`, `a[href]`, role button/link/menuitem/tab/slider, inputs, etc.), aria-labelled controls matching menu/avatar/profile/actions/like/comment/share/etc., compact avatar-like images, and plain header rows surrounding avatars/menu buttons. Includes overlaid headers even if they cover a large part of the video, but excludes full-surface media click layers covering ≥50% of the video. Caches per video for 250ms with explicit invalidation on show/scroll/resize/cleanup. |
| Toolbar placement/hiding | `content.js` | `positionOverlayToolbar`, `updateVideoOverlayPosition`, `showVideoOverlayFor`, `removeVideoOverlay` | Measures natural horizontal and vertical toolbar sizes without a max-width clamp (previously `max-width:100%` could squeeze buttons horizontally), asks `placeOverlayToolbar`, toggles `.mc-vertical` and `.mc-unplaced`. If every candidate overlaps a protected native region, `.mc-unplaced` hides the toolbar (`visibility:hidden`) instead of placing interactive surfaces over native UI. Invalidates protected cache on show/scroll/resize and clears toolbar references on cleanup. Still driven by the existing rAF/geometry lifecycle; no global z-index raise. |
| Pointer/interaction boundaries | `content.js` | Shadow CSS `.mc-toolbar` / `.mc-action`; `getOverlayActionAtPoint`; `resolveOverlayActionAtPoint`; existing window capture handlers | `.mc-toolbar` is `pointer-events:none`; only `.mc-action` buttons are `pointer-events:auto`. Hit-testing uses exact button rects (removed ±1px padding) and returns null when `.mc-unplaced`. `resolveOverlayActionAtPoint` rejects any point/element protected as native control before accepting click-through of the covering site layer. Capture listeners still stop propagation only for resolved real button hits; native header/menu clicks and video-area clicks outside buttons pass through untouched. |
| Regression tests | `tests/overlay-geometry.test.js` | 6 new tests (total **12**) | Placement avoids protected native header inside video, stays inside video; narrow video chooses vertical stack inside bounds; all-video obstacle reports `overlapsProtected` so content hides toolbar; `pointInRect`/`overlapArea` geometry; static contracts for pointer-transparent toolbar, exact button rect hit-testing, protected-control guards before `return hit`, capture-listener ordering. |
| Synthetic fixture coverage | `tests/instagram-interaction-test.html`, `tests/instagram-browser-tests.js` | New feed header avatar/username/menu, overlaid header video, narrow card, click/geometry helpers | Adds scenario fixtures and 13 new browser checks (total **42**): native header hit targets/clicks/no action; overlaid header toolbar avoids header and stays inside video; relocated hover highlight for Collect and Download transition; relocated Collect click once; video-area click outside buttons hits native covering layer and triggers no action; overlaid native header controls clickable/no action; toolbar hides when header fills video; narrow card vertical stack inside bounds/header-safe and click once. |
| Real unpacked-extension coverage | `tests/extension-e2e-tests.js` | Extended IG fixture + helpers; **12 new checks** (total **41**) | Real extension loaded in Edge: feed card overlay with native header; header avatar/username/menu unobstructed and receive real clicks with no collect/navigation; feed Collect works once; overlaid header relocation avoiding header, inside video bounds, hover highlight, Collect works once for correct video; overlaid header controls unobstructed and receive real clicks with no extra action; narrow card vertical stack inside video/header-avoiding and Collect works once. Existing Facebook hover/click/collect and Instagram drag/reel/fixed-header checks still pass. |
| Preserved behavior | `content.js`, `manifest.json`, resolver files | — | Local `z-index: 3` overlay host preserved (no global/high z-index); host stays inside video parent; Facebook homepage/Reels behavior unchanged; resolver thresholds/conflicts/identity resolution untouched; Instagram image drag-and-drop and carousel tests still pass; fixed/sticky page header occlusion unchanged; no full-card transparent blocker layer added. |

#### Cross-feature verification (Issue 2)

- `tests/overlay-geometry.test.js` — **12 passed, 0 failed**.
- `tests/instagram-browser-tests.js` (synthetic page-injected fixture, headless Edge) — **42 passed, 0 failed**.
- `tests/facebook-browser-tests.js` (synthetic page-injected fixture, headless Edge) — **16 passed, 0 failed**.
- `tests/extension-e2e-tests.js` (real unpacked extension, headless Edge, synthetic HTTPS fixtures mapped to instagram.com/facebook.com) — **41 passed, 0 failed**; includes real drag-and-drop metadata checks, Reel page checks, fixed-header behavior, Facebook overlay hover/click, and new native-header/narrow-card checks.
- `tests/cdp-run.js tests/overlay-dom-test.html 3500` — **12 PASS, FAILURES=0**.
- No test was deleted or weakened.

#### Environment-dependent limitation

Live logged-in Instagram/Facebook pages and real Chrome remain external/manual: synthetic fixtures and headless unpacked-Extension fixtures validate the implemented geometry/click behavior but do not prove current live site markup. A manual pass on a logged-in profile is still required (hover feed video near header, click avatar/username/menu, confirm toolbar relocates/hides as needed, click Collect/Download, check Reel page and carousel drag).

**Issue 2 status:** `COMPLETED` for repository implementation and synthetic + real unpacked-Edge fixture tests; `PARTIAL` for live logged-in Instagram/Facebook verification (manual/external); `BLOCKED` for real Google Chrome (not installed here).

---

### 18.3 Issue 3 — Gallery item card UI/UX redesign (`COMPLETED` automated Edge layout/interaction verification)

#### Pre-redesign layout problems (measured evidence)

Captured with the new harness before styling using `node tests/gallery-layout-test.js --snapshot` (stored in `tests/gallery-layout-before.txt`; 40 representative items: full/missing/long metadata, all states, images/videos, large collection):

| Viewport | Columns | Card width | Preview height | Cards with overflow | Controls outside card | Cards with title section | Cards with info section | Preview actions in preview |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1280×1000 | 5 | 231px | 160px | 3 | 9 | 0 | 0 | 0 |
| 820×900 | 3 | 240px | 160px | 3 | 9 | 0 | 0 | 0 |
| 600×900 | 2 | 258px | 160px | 3 | 9 | 0 | 0 | 0 |
| 380×900 | 1 | 309px | 160px | 3 | 9 | 0 | 0 | 0 |

Before the redesign: there was no dedicated title element or separated Information & Controls section, preview/selection/remove actions were not grouped into a preview section, controls could extend outside card bounds, previews used a fixed 160px height regardless of card width, and the quality dropdown was an absolute card-internal menu (measured 210px wide at left 1053px/right 1263px near the viewport edge at 1280px). Cards mixed media and metadata without a clear hierarchy.

#### Selected card structure and layout decisions

Each `.image-card` (`data-item-id`, `data-download-state`) now contains two explicit sections:

1. **Media Preview** (`.card-preview`)
   - `.card-viewport`: responsive media area with `aspect-ratio: 4 / 3` (width-driven, no fixed 160px height), `min-width: 0`, `object-fit: cover` media, video poster/fallback/play badge/duration/track badge.
   - `.card-preview-toolbar`: absolute overlay inside preview with `.card-preview-actions` (selection checkbox + preview/lightbox action) on the left and remove (`.btn-trash`) on the right. Only the buttons receive pointer events; toolbar container is pointer-transparent.
   - Preview/selection/remove buttons are 28px square controls with accessible titles/aria-labels and preserved existing actions.
2. **Information & Controls** (`.card-info`, flex column, `min-width: 0`, `flex: 1`)
   - `.card-source-row`: source domain (`.card-source-domain`, ellipsis with full `title`) + optional `.card-platform` badge (max-width with ellipsis).
   - `.card-title`: title/caption/alt fallback (`getItemTitleText`), 2-line clamp with `overflow-wrap:anywhere` and full `title` tooltip so long/multilingual titles stay readable without breaking layout.
   - `.card-meta`: wrapping metadata tags (`renderItemMetaHtml`: type, dimensions, video duration, slide index/count, post id) plus optional `.card-meta-tag.quality-info` (wraps for long quality labels).
   - `.card-controls-row`: pinned to bottom via `margin-top:auto`; collection/download status chip (`.download-state-chip state-*`) and `.card-controls-actions` containing the existing quality dropdown (when variants exist) and download/retry/disabled button. Wraps on narrow cards; no clipping.
   - Missing metadata falls back to `unknown source`, `Untitled video/image`, and core type/size tags; no empty sections.

Other decisions:

- Grid: `grid-template-columns: repeat(auto-fill, minmax(min(100%, 248px), 1fr))`, gap 16px, clamped page padding; responsive 1–4+ columns depending on viewport; cards stretch consistently per row.
- Quality menu: rendered as a fixed viewport-positioned menu via `positionQualityMenu` / `repositionOpenQualityMenus` (flip above when below-space is insufficient, clamp to viewport margins, max-height + `.is-scrollable` only when content exceeds available height, set width up to 240px). Closed menu has `display:none` so hidden options have zero rects. Card hover transform/overlay is disabled with `.dropdown-open` while open to avoid transformed-ancestor containment; menu repositions on window resize/scroll and after async variant-size updates.
- `min-width: 0` applied through grid/card/source/title/meta/control containers; `overflow:hidden` used only where content is intentionally clipped/ellipsized (media viewport crop, 2-line title clamp, source/tag ellipsis), not as a blanket card fix. No interactive controls/menus/tooltips are clipped outside the card.
- Visual identity (dark surfaces, amber accent, mono metadata labels, state colors, lightbox/shadows) preserved.

#### Files/functions changed

| Change | File | Location / function | Rationale |
|---|---|---|---|
| Card markup redesign | `gallery.js` | Card render block (formerly single card footer; now `.card-preview` + `.card-info`), `data-item-id`/`data-download-state`, existing handlers re-bound to new selectors | Separates media preview from information/controls and gives every card the same section hierarchy. |
| Text/meta helpers | `gallery.js` | `getItemTitleText`, `getItemSourceLabel`, `renderItemMetaHtml`, quality info rendering in `renderMenuOptions` | Deterministic fallbacks, escaped metadata, full-title tooltips, wrapping quality info. |
| Quality menu positioning | `gallery.js` | `positionQualityMenu`, `repositionOpenQualityMenus`, trigger click/size fetch hooks, window resize + capture scroll listeners | Keeps dropdown visible/clickable inside any viewport and prevents clipping/overflow; preserves quality selection persistence messages. |
| Card/styles | `gallery.html` | `.image-card`, `.image-card.dropdown-open`, `.card-preview`, `.card-preview-toolbar`, `.card-viewport`, `.card-info`, `.card-source-row`, `.card-title`, `.card-meta`, `.card-controls-row`, `.card-controls-actions`, `.quality-menu` fixed/open/scroll rules, responsive grid, `@media (max-width:720px)` header/meta/footer adjustments | Responsive layout, hierarchy, alignment, wrapping/truncation, viewport-safe dropdown. |
| Registration failure fix (Issue 1) | `gallery.js` | `performClaimedDownload()` image branch | Fail closed when manifest registration fails after dispatch. |
| Layout/interaction harness | `tests/gallery-layout-test.js` (plus `tests/gallery-layout-before.txt`, `tests/gallery-layout-after.txt`) | New Edge CDP harness with mock `chrome.runtime`, 40 representative items, 4 viewport widths, `--snapshot` metrics mode | Real-browser layout/overflow/consistency verification and before/after evidence; asserts preserved interactions. |
| Contract guards | `tests/gallery-contract.test.js` | New section-structure/responsive/menu contract tests (total **9**) | Guards separated sections, title clamp, `min-width:0`, grid formula, fixed quality menu rules, and registration failure branch. |

#### After-redesign measured evidence

From `tests/gallery-layout-after.txt` (`--snapshot`, same fixture):

| Viewport | Columns | Card width | Preview height | Cards with overflow | Controls outside card | Cards with title section | Cards with info section | Preview actions in preview | Row height diff |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1280×1000 | 4 | 290px | 216px | 0 | 0 | 40/40 | 40/40 | 40/40 | 0 |
| 820×900 | 2 | 374px | 279px | 0 | 0 | 40/40 | 40/40 | 40/40 | 0 |
| 600×900 | 2 | 270px | 201px | 0 | 0 | 40/40 | 40/40 | 40/40 | 0 |
| 380×900 | 1 | 341px | 254px | 0 | 0 | 40/40 | 40/40 | 40/40 | 0 |

Quality menu after redesign at 1280: 240px wide at left 996/right 1236/top 503/bottom 597 (inside viewport); viewport tests at 1280×900, 600×760, and 380×720 all assert the menu opens inside the viewport and options are clickable.

#### Functional preservation and test results (Issue 3)

`node tests/gallery-layout-test.js` — **49 passed, 0 failed**, covering:

- 40 cards render at 1280/900/600/380 widths (large collection); no page horizontal overflow; no card content overflow; no clipped information/controls; consistent row heights (0px diff); every card has Media Preview + Information & Controls sections, title/metadata, preview actions in preview section.
- Stable `data-item-id`; full image card shows source/platform/title/meta/status/quality/download/preview/remove; missing-metadata fallback without empty sections; failed video card shows Retry, error text, duration/quality/status/metadata; downloading card disables download with downloading state; all four download states render distinct chips.
- Quality menu opens in viewport at 1280×900, 600×760, 380×720; clicking an option updates selector label and persists via `updateImageQuality`.
- Preview opens/closes lightbox; checkbox updates selection/bulk UI; select-all toggles all cards; download action routes through background `beginItemDownload`; failed card retries via `beginItemDownload`; remove deletes/rerenders; enabled download control meets minimum target size and pointer cursor; no uncaught page exceptions.
- `node tests/gallery-contract.test.js` — **9 passed, 0 failed** including new card/menu/registration contracts.
- Existing download/lifecycle suites still pass (see §18.5), confirming gallery download paths/state semantics/ZIP/bulk behavior were not changed.

#### Environment-dependent limitation

Gallery layout/interaction verification uses the real `gallery.html`/`gallery.js` and shared modules served over local HTTP with a mock `chrome.runtime` in headless Edge. It does not use the user's live account data or a manually interactive Chrome/Edge window; a brief manual visual check in the installed browser (resize window, open quality menus, download/preview/remove) is still recommended.

**Issue 3 status:** `COMPLETED` for redesign, responsive/layout verification, and preserved automated behaviors in headless Edge with synthetic gallery data; manual visual spot-check remains optional/external.

---

### 18.4 Preservation matrix after Issues 1–3

| Feature/contract | Status | Evidence |
|---|---|---|
| Centralized downloads (`saveAs:false`, `uniquify`, `Media Collector/{Images,Videos,Archives}`) | Preserved | download-service 6, runtime 22 actual paths, source audit only service calls `chrome.downloads.download` |
| Download lifecycle/completion/failure/cancellation/retry/duplicate prevention/ZIP | Preserved + fail-closed image registration fix | download-state 16, lifecycle 18, gallery contract 9 |
| Download diagnostics (intended/actual filename, options, id, redacted URL) | Preserved | lifecycle + runtime tests |
| Identity resolver thresholds/conflicts/validation/snapshots | Untouched | resolver unit 28, background pass, extractor all pass, facebook-reels 5, real extension resolved clicks |
| Overlay local stack/low z-index/fixed-header precedence/hover feedback | Preserved | overlay-geometry 12, overlay-dom 12, browser fixtures, real extension 41 |
| Native header avatar/username/menu protection + safe toolbar placement | Added | overlay-geometry placement tests, IG browser 42, real extension 41 |
| Video-area native clicks and site click layers | Preserved | IG browser native-layer click test + existing covering-layer/route tests, real extension native video/header clicks |
| Instagram drag-and-drop / carousel metadata / Reel / Facebook | Preserved | IG browser 42 (carousel drag tests), FB browser 16, real extension 41 (drag metadata, FB hover/collect) |
| Gallery preview/remove/individual download/quality selection/platform/status/retry/bulk/ZIP/metadata/filtering/sorting | Preserved | gallery-layout 49, gallery-contract 9, download suites |
| Gallery responsive layout, section hierarchy, no overflow/clipping, viewport quality menu | Redesigned + verified | gallery-layout 49, before/after metrics in §18.3 |
| Storage schema / collection vs download state semantics | Unchanged | download-state 16, lifecycle 18, gallery contract |
| No global z-index increase / no full-card blocker / no disabled native controls / no broad event capture / no duplicate download implementation | Preserved | static contracts + source diff audit |

---

### 18.5 Consolidated test results after Issues 1–3

All commands run from `D:\Projects\Extentions\Media-Collector`. Tests are categorized explicitly:

| Category | Suite | Command | Result |
|---|---|---|---|
| Node unit | Media utils | `node tests/media-utils.test.js` | **11 passed**, 0 failed |
| Node unit | Identity resolver | `node tests/media-identity-resolver.test.js` | **28 passed**, 0 failed |
| Node unit/integration | Background service worker | `node tests/background.test.js` | **passed** (exit 0) |
| Node integration | Platform extractors + content integration | `node tests/extractor-test.js` | **all suites passed**, FAILURES=0 |
| Node unit | Download state/path | `node tests/download-state.test.js` | **16 passed**, 0 failed |
| Node integration | Download lifecycle | `node tests/download-lifecycle.test.js` | **18 passed**, 0 failed |
| Node audit | Download service centralization | `node tests/download-service.test.js` | **6 passed**, 0 failed |
| Node unit | Facebook Reels resolver | `node tests/facebook-reels-resolver.test.js` | **5 passed**, 0 failed |
| Node contract | Manifest injection guard | `node tests/manifest-injection.test.js` | **4 passed**, 0 failed |
| Node unit/contract | Overlay geometry + static guards | `node tests/overlay-geometry.test.js` | **12 passed**, 0 failed |
| Node contract | Gallery contracts | `node tests/gallery-contract.test.js` | **9 passed**, 0 failed |
| Synthetic browser fixture (headless Edge, page-injected) | Instagram overlay + carousel drag | `node tests/instagram-browser-tests.js` | **42 passed**, 0 failed |
| Synthetic browser fixture (headless Edge, page-injected) | Facebook homepage/Reels overlay | `node tests/facebook-browser-tests.js` | **16 passed**, 0 failed |
| Synthetic browser fixture (headless Edge, CDP) | Overlay DOM/stacking | `node tests/cdp-run.js tests/overlay-dom-test.html 3500` | **12 PASS**, FAILURES=0 |
| Synthetic browser fixture (headless Edge, CDP) | Identity DOM collector | `node tests/cdp-run.js tests/identity-dom-test.html 4000` | **20 PASS**, FAILURES=0 |
| Synthetic browser fixture (headless Edge, CDP) | Stream mux/pipeline | `node tests/cdp-run.js tests/mux-test.html 15000` | **17 PASS**, FAILURES=0 |
| Synthetic browser fixture (headless Edge, HTTP + mock runtime) | Gallery layout/interaction | `node tests/gallery-layout-test.js` | **49 passed**, 0 failed |
| Real unpacked extension (headless Edge, synthetic HTTPS fixtures mapped to domains, clean temp profile) | Download runtime | `node tests/download-runtime.test.js` | **22 passed**, 0 failed |
| Real unpacked extension (headless Edge, synthetic HTTPS fixtures mapped to domains, clean temp profile) | Extension e2e (resolver worlds, hover/click, headers, drag, FB) | `node tests/extension-e2e-tests.js` | **41 passed**, 0 failed |
| Manual/external | Logged-in live Instagram/Facebook | — | `PARTIAL` / not available in this environment |
| Manual/external | User's actual Chrome/Edge profile downloads/policies/extensions | — | `BLOCKED`; diagnostics/manual steps in §17.9/§15.4 |

Test category caveats: synthetic page-injected fixtures and local gallery HTTP/mock-runtime tests are **not** live-site or live-profile evidence; real unpacked-extension tests load the actual repository extension in headless Microsoft Edge with a clean temporary profile and synthetic HTTPS fixtures mapped to `instagram.com`/`facebook.com` (HSTS-safe), but are still not logged-in live Instagram/Facebook and are not Google Chrome (Chrome is not installed here).

---

### 18.6 Final status summary for Issues 1–3

| Issue | Status | Summary |
|---|---|---|
| **1 — Download directory / Save As** | `COMPLETED` (repository/runtime) / `BLOCKED` (user profile) | Re-audited all entry points; single centralized service remains; clean-profile real Edge lands under `Media Collector/{Images,Videos,Archives}` with `saveAs:false`/`uniquify`; external `onDeterminingFilename` override remains the confirmed environment mechanism; fixed image branch to fail closed on registration failure; tests pass. User-profile verification remains manual. |
| **2 — Instagram overlay native header / safe placement** | `COMPLETED` (repository/fixtures) / `PARTIAL` (live logged-in) / `BLOCKED` (Google Chrome) | Protected native regions collected per post, toolbar placed via geometry scoring (horizontal/vertical, fits inside video, avoids overlaps, hidden if unavoidable), exact button hitboxes only, pointer-transparent parent; feed header avatar/username/menu untouched; overlaid-header relocation/narrow stacking/video-area native clicks verified in synthetic fixture (IG 42) and real unpacked Edge extension (41); Facebook/Reels/drag preserved; no z-index raise or broad blocker. Live logged-in manual pass remains. |
| **3 — Gallery card UI/UX redesign** | `COMPLETED` (automated headless Edge layout/interaction) / manual visual spot-check external | Two explicit sections (Media Preview + Information & Controls), consistent alignment/hierarchy, responsive grid, `min-width:0`, wrapping/truncation with tooltips, viewport-clamped fixed quality menu, missing/long metadata handled; before/after metrics: overflow 3→0, controls outside card 9→0, cards with title/info/preview actions 0→40/40 at all widths, consistent row heights; gallery-layout 49/0 preserves preview/remove/download/quality/status/retry/bulk/selection/ZIP contract; no storage/download-state semantic changes. |
| Scope protection | `COMPLETED` | All changes uncommitted; no reset/revert; resolver/download state/paths/service/background untouched in this follow-up except existing working-tree state; no test deleted/weakened; `tests/` gitignored; transient `tests/tmp-gallery-layout-run.txt` removed. |

**Remaining manual checks (external):**

1. User's actual Chrome/Edge profile: reload unpacked extension, temporarily disable download-manager extensions, check `chrome://settings/downloads` / `chrome://policy`, trigger image/video/ZIP downloads, confirm on-disk paths and no Save As; if wrong, inspect `chrome.storage.local.downloadDiagnostics` (`requestedOptions` vs `actualFilename`).
2. Logged-in Instagram/Facebook: feed video with header avatar/username/menu — hover and confirm toolbar sits clear of header, avatar/username/menu clicks open native UI, Collect/Download highlight/click once, narrow viewport/card sizes, closing menu/video area clicks behave natively; Reel page and Facebook overlay still work; carousel drag-drop still works.
3. Gallery: open installed extension gallery with real collection items; resize window through narrow/medium/wide widths, open quality menu near bottom/right edges, verify no clipping/overflow and preview/remove/download/retry/bulk actions still work.
4. If available, run same automated suites in Google Chrome (Edge 159.0.4402.78 used as Chromium proxy here).

---

## 19. Follow-up Issues 4–5 — Home Feed Overlay Placement Stability and Video Identity Association

**Scope:** Two remaining Instagram / Facebook Home Feed issues were investigated and fixed on top of all prior uncommitted work. No reset, revert, stash, overwrite, or commit was performed. Existing user changes remain in the working tree.

### 19.1 Issue 4 — Unstable Collect/Download toolbar positioning (`PARTIAL`: fixed + verified in real unpacked Edge fixtures; live authenticated site verification unavailable)

#### Observed symptoms

- On Instagram and Facebook Home Feed videos/Reels the Collect/Download toolbar could appear at the top, bottom, middle, or an unexpected location, and moved between interactions/page updates.
- Real unpacked-extension baseline reproduction (`tests/home-feed-e2e-tests.js`, before fix) on a Reels-style Home Feed card with an overlaid native header and dynamically arriving/removing native action rail/caption controls sampled the toolbar at three distinct video-relative positions over 2.5 seconds:
  - IG: `["8,442,mc-toolbar","82.7,225,mc-toolbar","82.7,442,mc-toolbar"]` (bottom-left → middle-right → bottom-right).
  - FB: same three relative positions `["8,442,mc-toolbar","82.7,225,mc-toolbar","82.7,442,mc-toolbar"]`.
- Baseline test failure: `FB toolbar stays in one stable relative position across dynamic feed controls` (and the equivalent IG check once the dynamic controls were triggered by hover). Before screenshots `01`/`02` and `08`/`09` show the toolbar in different vertical positions across the control cycle.

#### Confirmed root causes (code-path + runtime evidence)

1. **Per-frame full recalculation and forced re-measurement** — `content.js` `startOverlayLoop()` called `updateVideoOverlayPosition()` on every `requestAnimationFrame`; `positionOverlayToolbar()` re-toggled `.mc-vertical` and measured both horizontal and vertical toolbar sizes on every call (`measure(false)` / `measure(true)`), then re-ran placement. Styles were written with `!important` every frame even when unchanged.
2. **Corner/middle jump scoring** — `lib/overlay-geometry.js` `placeOverlayToolbar()` evaluated only 8 fixed anchor candidates and scored globally by total protected overlap. Any obstacle intersecting the top-right candidate caused selection of a distant bottom/middle candidate (lowest overlap anywhere), so transient/lazy-loaded native controls (action rail, caption/audio overlay, mute/header controls) moved the toolbar between opposite corners/middle.
3. **Time-based protected-region cache and stale geometry** — `getProtectedNativeRegions()` cached per video for 250 ms and was invalidated on show/scroll/resize/cleanup, not on relevant DOM/layout changes. Re-scans happened on a timer; cached viewport rects could be stale relative to an updated video rect during layout shifts; rows of hidden controls (`opacity: 0`/visually hidden but still having rects) were treated as obstacles; `collectProtectedNativeRegions()` could repeatedly produce different obstacle sets as feed UI hydrated.
4. **Scroll invalidation caused unnecessary recomputation** — the `window` scroll capture handler called `invalidateOverlayProtectedCache()` before every update, forcing a fresh scan/placement calculation even though scrolling only translates video and obstacles together.
5. **Recycled/reparented video not re-hosted** — the rAF loop only re-attached the overlay when the overlay itself disconnected; if the site kept both video and overlay connected but moved the video into a new wrapper, the overlay stayed in the old parent and could be positioned relative to the wrong box.

#### Changes made (exact files/functions)

| File | Function / area | Change |
|---|---|---|
| `lib/overlay-geometry.js` | `placeOverlayToolbar`, new helpers `normalizedClampRange`, `candidateNameForRect`, `placementScore`, `evaluatePlacementRect`, `reanchorPrevious` | Deterministic geometry-driven placement: fixed preferred top-right anchor; candidate x/y coordinates derived from video bounds and actual protected obstacle edges ± margin (no hardcoded offsets beyond existing configurable `margin: 8`); prefer nearest safe position to top-right instead of jumping to far corners; horizontal/vertical orientation selection; `previous` placement is preserved/anchored across toolbar-size/video-size changes when still safe; returns `overlapsProtected: true` when every position overlaps so content hides rather than covering native UI. |
| `content.js` | overlay state + `invalidateOverlayToolbarSizes`, `invalidateOverlayPlacementState`, `resetSingleOverlayButton`, `setOverlayButtonFeedback`, `ensureVideoOverlay`, `handleVideoOverlayAction` | Toolbar size measurements cached (`getOverlayToolbarSizes`) and invalidated only when button content/feedback changes; sticky `overlayLastPlacement`; placement/applied style state tracking (`overlayPlacementSignature`, `overlayAppliedPlacementState`, `overlayAppliedHostGeometry`). |
| `content.js` | `getProtectedNativeRegions`, `collectProtectedNativeRegions`, `isProtectedRegionVisible`, `overlayProtectedCache` | Removed 250 ms time expiry; cache is dirty-driven (DOM mutation in active post scope, show/resize/remove) and pure translation shifts cached rects with the video; hidden/zero-opacity/invisible controls excluded; protected cache not invalidated by scroll. |
| `content.js` | `positionOverlayToolbar` | Builds a rounded geometry signature (video size, toolbar sizes, sorted relative protected rects); skips `placeOverlayToolbar` and DOM style writes when geometry is unchanged; compares applied orientation/left/top before writing; passes `previous: overlayLastPlacement`. |
| `content.js` | `updateVideoOverlayPosition`, `startOverlayLoop`, `showVideoOverlayFor`, `hideVideoOverlay`, `removeVideoOverlay`, new `ensureOverlayScopeObserver`/`disconnectOverlayScopeObserver` | Only applies host styles when local geometry changes; re-hosts overlay when video moves to a new parent; observes active post scope mutations to dirty protected cache; resets placement state on show/remove; disconnects scope observer on hide/remove. |
| `content.js` | scroll/resize handlers | Scroll no longer invalidates protected cache (translation handled by cached rect shift); hover cleared; host position updates only when geometry changed. Resize still invalidates. |

No z-index change (local `3` preserved), no full-card blocker/event interception changes, no hardcoded per-site offsets, pointer-transparent host/toolbar and button hit-testing preserved.

#### New regression coverage (Issue 4)

- `tests/overlay-geometry.test.js` (12 → **16** passed): deterministic repeated calculations near top-right; sticky placement does not jump for unrelated transient controls, relocates only when covered, and does not jitter back; resize/aspect change re-anchors right/top safely and narrow card uses vertical stack; static guards for size caching, placement signature, scope observer, protected-region visibility filter, reparent handling, no per-frame measure toggling, and no scroll cache invalidation.
- `tests/home-feed-e2e-tests.js` (new real unpacked Edge extension suite): dynamic feed controls stability sample, native overlay header avoidance, layout shift, scroll attachment, video/container resize, narrow vertical stack, recycled/reparented video re-host, multiple videos visible. After fix: **25 passed, 0 failed** (baseline before fix: 15 passed, 5 failed reproducing both issues).
- Existing overlay geometry/browser/extension suites preserved (see §19.3).

#### Real-browser verification (Issue 4)

- Browser: **Microsoft Edge 159.0.4402.78** (Chromium-based; Chrome not installed in environment) launched headless with the actual unpacked extension from `D:\Projects\Extentions\Media-Collector`, clean temporary profile, `--load-extension`, synthetic HTTPS fixtures mapped to `instagram.com`/`facebook.com` via host resolver + test cert, viewport 1280×900.
- After fix: IG/FB dynamic control cycle holds one relative position; toolbar sits top-right below native overlay header and stays inside video bounds; resize/layout-shift/scroll preserve relative placement; narrow cards stack vertically inside video; reparented video keeps overlay attached; genuine conflict refusal and dedicated Reel baseline still work.
- Screenshots inspected before/after (paths in §19.4): no overlap with native header/avatar/menu/action controls, no clipping, no visible flicker/jump in after screenshots.

---

### 19.2 Issue 5 — “Conflicting video identity evidence” on Home Feed (`PARTIAL`: fixed + verified in real unpacked Edge fixtures; live authenticated site verification unavailable)

#### Observed symptoms

- Clicking Collect or Download on Instagram/Facebook Home Feed videos/Reels reported: `Conflicting video identity evidence — refusing to collect the wrong video.`
- Dedicated Reel URLs (e.g. `instagram.com/reel/...`) worked.
- Real unpacked-extension baseline reproduction (`tests/home-feed-e2e-tests.js` before fix):
  - IG Home Feed wide card (`AAA111` click layer + `/reels/audio/90001/` + related `/p/CCC333/`): Collect failed with exact conflict error, no item stored.
  - IG Home Feed Reel card (`BBB222` click layer + audio link): failed with exact conflict error.
  - FB Home Feed wide card (`222222` click layer + `/reel/999999/` preview link + shared post links): failed with exact conflict error.
  - Dedicated IG/FB Reel baselines both succeeded; genuine ambiguous cards both refused with conflict (safety preserved).
- Diagnostic fixture (`tests/tmp-home-feed-diag.js` during investigation, removed afterward) showed snapshot evidence:
  - IG simple feed: `AAA111` + `audio` → resolver `conflicting_dom_identity_evidence` (`selected element container yielded conflicting strong identities (AAA111,audio)`).
  - IG feed with related link: `AAA111` + `CCC333` + `audio`.
  - FB wide: `222222` + `999999`.

#### Confirmed root causes (code-path + runtime evidence)

1. **Container-wide link collection without video association** — `lib/media-identity-dom.js` `extractIdentityEvidence()` collects link evidence from the post/article container via adapters (`LINK` step); `content.js` `domLinkEvidence(container, patterns)` scanned **every** `a[href]` inside the container and accepted every regex match regardless of whether that link belongs to the selected video. Home Feed cards contain auxiliary links (audio attribution, related/preview thumbnails, shared/original post links, comments, hidden preview links) in the same `<article>`/`role=article` container; dedicated Reel pages have a narrow viewer/local container/page URL identity, so they did not collect the extra competing identities.
2. **Instagram URL false-positive identity** — `content.js` Instagram adapter regex `/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/` and `page-extractor.js` `extractIdFromUrl('instagram')` matched `/reels/audio/<numericId>/` and captured `"audio"` as a post ID. That produced a second strong post identity alongside the real reel shortcode.
3. **Effect in resolver** — with multiple distinct strong post/media IDs in `snapshot.identityEvidence`, `lib/media-identity-resolver.js` `resolve()` sets `strongByKind.{post,media}.size > 1`, raises hard global contradiction `conflicting_dom_identity_evidence`, and returns `CONFLICT` without selection; `content.js` renders the generic conflict message. No resolver thresholds/rules were changed.
4. **Same false association class on Facebook** — preview/thumbnail links (`/reel/999999/`) inside the selected video’s local single-video container were collected alongside the full-surface video click layer `/reel/222222/`, yielding two strong media identities even though the click layer uniquely covers the selected video.

#### Changes made (exact files/functions)

| File | Function / area | Change |
|---|---|---|
| `content.js` | New `extractInstagramPostIdFromHref` + `INSTAGRAM_RESERVED_PATH_IDS`; updated Instagram adapter `extractFromLinks`, `pageUrlIdentity`; `matchPlatformLinkId` Instagram case | Parse only URL pathname with anchored `/reel|reels|p|tv/<shortcode>` pattern and reject reserved non-post path segments (`audio`, `original_audio`, `music`, `explore`, `search`, etc.). Fixes `/reels/audio/...` false identity while preserving valid reel/post/tv links. |
| `content.js` | `domLinkEvidence(container, patterns, options)` + new `isLinkStronglyAssociatedWithVideo`, `isLinkInLocalMediaShell`, `overlapRectArea` | Collect matching links with their anchor elements; when a selected `video` is supplied, prefer links strongly associated with that video (wraps video or covers ≥50% of video area — e.g. full-surface click layer) and ignore unrelated preview/thumbnail/audio/caption links; if none, prefer links in the tight single-video local media shell (≥85% video coverage, area ≤1.75× video); if neither signal exists, fall back to all matches so genuinely ambiguous/conflicting containers still yield conflict. Dedupe by kind+id. |
| `content.js` | Instagram/Facebook adapters `extractFromLinks(container, video)` | Pass selected video into `domLinkEvidence` options; existing `media-identity-dom.js` call site already passes video as second arg. |
| `page-extractor.js` | New `extractInstagramPostIdFromUrl`; `extractIdFromUrl` Instagram case | Same reserved-path validation for page URL extraction. |
| Preserved | `lib/media-identity-resolver.js`, `lib/media-identity-dom.js`, `background.js`, `gallery.js`, `lib/download-*` | Resolver thresholds/scoring/conflict detection, DOM collector snapshot structure, centralized download service, gallery/quality/retry/ZIP/lifecycle untouched in this fix. |

#### New regression coverage (Issue 5)

- `tests/instagram-interaction-test.html` + `tests/instagram-browser-tests.js` (42 → **46** passed): Home Feed card with audio + related + preview + hidden preview + hidden second video selects only `777777` and resolves correct video/post despite competing network candidate `999999`; genuine conflicting post links still conflict/refuse; two strongly overlapping conflicting click layers are not arbitrarily narrowed and still conflict/refuse.
- `tests/facebook-reels-test.html` + `tests/facebook-browser-tests.js` (passed, 0 failed): Home Feed card with click layer `888888`, preview `999999`, shared post links, hidden video picks only `888888`, resolves video `888888` + post `911111` with competing network candidates; two strongly overlapping conflicting click layers still conflict; existing slider/preload/ambiguity/Reel tests preserved.
- `tests/home-feed-e2e-tests.js` (real unpacked Edge extension): IG Home Feed Collect (`AAA111`), IG Reel card Collect (`BBB222`), IG Download lifecycle, FB Home Feed Collect (`222222`), FB Reel card Collect (`444444`), FB Download lifecycle, genuine conflict refusal, IG/FB dedicated Reel baselines. After: **25 passed, 0 failed**.

---

### 19.3 Consolidated test commands and actual results after these fixes

All commands run from `D:\Projects\Extentions\Media-Collector` on Windows with Node.js; browser tests use Microsoft Edge 159.0.4402.78.

| Category | Suite | Command | Actual result |
|---|---|---|---|
| Node unit | Media utils | `node tests/media-utils.test.js` | **11 passed**, 0 failed |
| Node unit | Identity resolver | `node tests/media-identity-resolver.test.js` | **28 passed**, 0 failed |
| Node integration | Background service worker | `node tests/background.test.js` | **passed** (exit 0) |
| Node integration | Platform extractors + integration | `node tests/extractor-test.js` | **all suites passed, FAILURES=0** |
| Node unit | Download state/path | `node tests/download-state.test.js` | **16 passed**, 0 failed |
| Node integration | Download lifecycle | `node tests/download-lifecycle.test.js` | **18 passed**, 0 failed |
| Node audit | Download service centralization | `node tests/download-service.test.js` | **6 passed**, 0 failed |
| Node unit/contract | Overlay geometry + static guards (new 4 tests) | `node tests/overlay-geometry.test.js` | **16 passed**, 0 failed |
| Node contract | Gallery contracts | `node tests/gallery-contract.test.js` | **9 passed**, 0 failed |
| Node unit | Facebook Reels resolver | `node tests/facebook-reels-resolver.test.js` | **5 passed**, 0 failed |
| Node contract | Manifest injection guard | `node tests/manifest-injection.test.js` | **4 passed**, 0 failed |
| Page-injected browser (edge headless) | Instagram overlay/drag/Home Feed identity (new 4 checks) | `node tests/instagram-browser-tests.js` | **46 passed**, 0 failed |
| Page-injected browser (edge headless) | Facebook homepage/Reels/Home Feed identity (new checks) | `node tests/facebook-browser-tests.js` | **16 passed**, 0 failed (identity suite `FAILURES=0`) |
| CDP fixture (edge headless) | Overlay DOM/stacking | `node tests/cdp-run.js tests/overlay-dom-test.html 3500` | **12 PASS**, FAILURES=0 |
| CDP fixture (edge headless) | Identity DOM collector | `node tests/cdp-run.js tests/identity-dom-test.html 4000` | **20 PASS**, FAILURES=0 |
| CDP fixture (edge headless) | Stream mux/pipeline | `node tests/cdp-run.js tests/mux-test.html 15000` | **17 PASS**, FAILURES=0 |
| Browser layout (local gallery) | Gallery layout/interaction | `node tests/gallery-layout-test.js` | **49 passed**, 0 failed |
| Real unpacked extension (Edge clean profile, synthetic HTTPS domains) | Download runtime | `node tests/download-runtime.test.js` | **22 passed**, 0 failed; actual files under `DownloadsTest\Media Collector\{Images,Videos,Archives}\...` |
| Real unpacked extension (Edge clean profile, synthetic HTTPS domains) | Extension e2e (worlds, hover, headers, drag, FB) | `node tests/extension-e2e-tests.js` | **41 passed**, 0 failed |
| Real unpacked extension (Edge clean profile, synthetic HTTPS domains) | Home Feed e2e before fix (baseline reproduction) | `node tests/home-feed-e2e-tests.js` (before harness edits) | **15 passed, 5 failed** (IG/FB toolbar movement + IG/FB conflict errors); genuine conflict refusal and dedicated Reel baselines passed |
| Real unpacked extension (Edge clean profile, synthetic HTTPS domains) | Home Feed e2e after fix (new, includes screenshots) | `node tests/home-feed-e2e-tests.js --after` | **25 passed, 0 failed** |
| Real-browser screenshot inspection | Before/after PNGs under `docs/screenshots/home-feed/` | See §19.4 | Inspected; after shows stable top-right placement clear of native headers/controls; before shows moved positions and conflict error |

No existing test was deleted, skipped, weakened, or rewritten to pass; only additions and the new real-browser test script were added. The new fixture records use unique post IDs to avoid colliding with existing fixture video IDs.

### 19.4 Screenshots (real unpacked Edge extension, 1280×900 viewport)

Directories:
- Before: `docs/screenshots/home-feed/before/`
- After: `docs/screenshots/home-feed/after/`

| File(s) | What it demonstrates |
|---|---|
| `01-ig-reel-overlaid-header-initial.png`, `02-ig-reel-dynamic-controls-end.png` | **Issue 4 — IG:** Reels-style Home Feed card with overlaid native avatar/username/menu header; before toolbar moves bottom-left → middle/bottom-right as dynamic native action rail/caption controls appear/removed; after toolbar stays fixed top-right below native header, clear of controls in both states. |
| `08-fb-reel-overlaid-header-initial.png`, `09-fb-reel-dynamic-controls-end.png` | **Issue 4 — FB:** Equivalent Facebook Home Feed card; before toolbar jumps between middle/bottom positions during dynamic control cycle; after stable top-right below native header, inside video. |
| `03-ig-feed-wide-with-native-header.png`, `10-fb-feed-wide-with-native-header.png` | Wide Home Feed cards with native header above, overlaid header/avatar/menu, preview thumbnail, caption controls. After toolbar placed top-right inside video avoiding preview/header; before placement bottom-right. |
| `03b-ig-feed-resized-video.png`, `10b-fb-feed-resized-video.png` | After fix only (supplemental; added when real-browser harness expanded): video/container resized to 300×260 while hovered; toolbar re-anchors inside resized video, stays right/top-aligned below native header, no overlap/clipping. |
| `04-ig-feed-narrow-multiple-visible.png`, `12-fb-feed-narrow-multiple-visible.png` | Narrow 150px card alongside wide/Reels/multiple video cards: toolbar stacks vertically, fits fully inside video bounds, avoids header/interactive controls; multiple feed videos remain independently targetable. |
| `05-ig-feed-collect-interaction.png`, `11-fb-feed-collect-interaction.png` | **Issue 5 + Collect interaction:** Before shows exact red `Conflicting video identity evidence — refusing to collect the wrong video.` status on IG/FB Home Feed; after shows `Collected` feedback on the selected card with correct stored video identity (IG `AAA111`, FB `222222`) and no navigation. |
| `05b-ig-feed-download-interaction.png`, `12b-fb-feed-download-interaction.png` | After fix only (supplemental): Download click on Home Feed card shows `Downloading…` + `Download started — status updates after the browser confirms it.` and item enters centralized download lifecycle for correct video (`ig-eee555.mp4` / `fb-777777.mp4`); synthetic fixture media later fails actual fetch/mux (real download runtime suite covers actual disk downloads). |
| `06-ig-genuine-conflict-refusal.png`, `13-fb-genuine-conflict-refusal.png` | Genuine ambiguous Home Feed cards (conflicting post/reel links with no unambiguous local association) still display conflict refusal after fix; safety preserved (before and after). |
| `07-ig-dedicated-reel-baseline.png`, `14-fb-dedicated-reel-baseline.png` | Dedicated Reel URL baseline pages working before and after; toolbar stable top-right below header, correct identity resolved (`AAA111` / `222222`). |

Visual inspection notes: after screenshots show toolbar anchored consistently top-right inside its video (or vertical top-right on narrow cards), below overlaid native headers and clear of action rails/captions/preview thumbnails; no clipping outside video bounds, no overlap with avatar/username/menu/native buttons, no position flicker across dynamic-control screenshots. Before screenshots show the toolbar alternating bottom/middle positions and the untruncated conflict error blocking Home Feed collection/download.

### 19.5 Remaining limitations / blocked verification

1. **Live authenticated Instagram/Facebook Home Feed verification unavailable (`PARTIAL`/`BLOCKED` for live site):** the local Edge default profile contained zero Instagram/Facebook cookies and unauthenticated live pages redirect to login walls; live Home Feed could not be loaded/logged in here. All real-browser verification used the actual unpacked extension in real Microsoft Edge with controlled HTTPS fixture pages mapped to the real domains, not a live account. Manual logged-in verification remains required: reload unpacked extension, open Home Feed, hover feed video/Reel, confirm toolbar stays top-right/vertical inside video clear of header/avatar/menu/action controls across scroll/dynamic updates/narrow cards, click Collect and Download (no conflict error, correct video in gallery), confirm dedicated Reel and genuine ambiguous safety behavior.
2. **Real Google Chrome unavailable (`BLOCKED` for exact Chrome):** Microsoft Edge 159.0.4402.78 (Chromium-based) was used as the installed real browser; Chrome was not installed on this machine.
3. **Live site DOM drift:** real Instagram/Facebook markup/classes/click layers/audio/preview links and lazy rendering may differ from fixtures; the association rules are generic/geometry+DOM based (full-surface click layer, local media shell, URL-path validation) but real logged-in markup should still be spot-checked.
4. **Fixture Download media:** fake MP4 bytes in `tests/home-feed-e2e-tests.js` intentionally let Download reach the centralized autoDownload lifecycle and UI status, then fail actual media fetch/mux; actual downloads are verified separately by `tests/download-runtime.test.js` (22 passed, real files under `Media Collector/{Images,Videos,Archives}`) and download lifecycle suites.
5. **All changes remain uncommitted**; no git commit/reset/revert was performed. Temporary diagnostics (`tests/tmp-home-feed-diag.*`) were removed.

### 19.6 Final status summary for Issues 4–5

| Issue | Status | Summary |
|---|---|---|
| **4 — Unstable overlay toolbar positioning (IG/FB Home Feed)** | **`PARTIAL`** (fixed + verified in real unpacked Edge fixtures; live authenticated site verification incomplete) | Root causes: per-frame re-measure/recalc, 8-corner global overlap scoring causing jumps, 250 ms stale protected cache incl. hidden controls, scroll invalidation, missing video reparent handling. Implemented deterministic top-right geometry-edge placement with sticky previous placement, geometry signature gating, cached toolbar sizes, dirty-driven scope mutation cache, visibility filtering, shift-on-translation cache, reparent rehost. Verified in real Edge unpacked-extension Home Feed fixtures (25/25 after vs 5 failures before) and screenshots before/after; live logged-in IG/FB remains external/manual. |
| **5 — Conflicting video identity evidence on Home Feed (IG/FB)** | **`PARTIAL`** (fixed + verified in real unpacked Edge fixtures; live authenticated site verification incomplete) | Root causes: container-wide `domLinkEvidence` collected auxiliary/preview/audio links as strong identities; IG regex falsely matched `/reels/audio/...` as POST id `"audio"`; resolver correctly raised conflict from multiple strong IDs. Implemented URL-path validation (IG reserved paths), video-associated link filtering (full-surface click layer / local media shell preference), preserved fallback conflict for genuinely ambiguous evidence and untouched resolver thresholds/conflict rules. Verified real Edge extension Home Feed Collect/Download for IG & FB, competing candidates, hidden media/preview links, genuine conflict refusal, dedicated Reel baselines; live logged-in IG/FB remains external/manual. |
| Scope protection | **`COMPLETED`** | All changes uncommitted; prior uncommitted work preserved; no reset/revert/commit; resolver/download service/gallery/background logic preserved; no test deleted/weakened/skipped; no z-index increase/broad interception/duplicate download path. |

---

## 20. Follow-up Adjustment — Instagram Home Feed Bottom-Left Toolbar Preference

**Scope:** Narrow positioning-only adjustment requested after Issues 4–5: Instagram Home Feed toolbar buttons should prefer the bottom-left safe area inside the actual video bounds instead of top-right. Facebook, dedicated Instagram Reel pages, general placement arithmetic defaults, identity resolution, downloads, and Gallery behavior must remain unchanged. All changes remain uncommitted.

### 20.1 Implementation changes

| File | Area | Change |
|---|---|---|
| `lib/overlay-geometry.js` | `placeOverlayToolbar`, `placementScore`, `reanchorPrevious` | Added opt-in `preferredAnchor` option; default remains `'top-right'` with unchanged existing behavior. When `'bottom-left'` is requested, the same deterministic geometry/obstacle-edge grid scores candidates toward bottom-left (left/bottom gaps), keeps sticky resizing anchored to left/bottom (including bottom-prefix candidate anchoring), and preserves safe fallback when bottom-left is obstructed or all candidates overlap protected controls. |
| `content.js` | New `isInstagramHomeFeedToolbarContext`, constants `IG_HOME_FEED_TOOLBAR_PREFERRED_ANCHOR = "bottom-left"`, `IG_HOME_FEED_TOOLBAR_INSET = 12`; `positionOverlayToolbar` | Bottom-left preference and 12px consistent inset are passed only when the active video is detected as Instagram Home Feed: Instagram platform, not a dedicated `/reel|reels|p|tv/<id>/` URL, not inside a dialog or fixed media viewer, and either path `/`/`/home` or feed-like sibling post/video structure. Context/anchor/inset are included in the placement signature so route/context changes recompute safely. All other contexts keep `preferredAnchor: "top-right"` and existing margin `8`. |

No changes were made to identity resolution, confidence scoring, conflict detection, extraction, collection, download, Gallery behavior, global z-index, event interception, or Facebook/dedicated Reel placement logic.

### 20.2 Tests and actual results

| Suite | Command | Actual result |
|---|---|---|
| Overlay geometry unit/contract (new bottom-left opt-in, inset, resize, obstruction fallback, context scoping tests) | `node tests/overlay-geometry.test.js` | **18 passed**, 0 failed |
| Instagram page-injected browser suite (new Home Feed bottom-left clearance + dedicated Reel top-right preservation checks) | `node tests/instagram-browser-tests.js` | **48 passed**, 0 failed |
| Facebook page-injected browser suite (new Facebook top-right preservation check) | `node tests/facebook-browser-tests.js` | **17 passed**, 0 failed |
| Real unpacked Edge extension Home Feed e2e (bottom-left wide/Reel/narrow/reparent/resize, button clearance + hover hitboxes, obstruction fallback, Facebook & dedicated IG/FB top-right preservation) | `node tests/home-feed-e2e-tests.js --after` | **34 passed**, 0 failed |
| Real unpacked Edge extension e2e (existing worlds/hover/headers/drag/FB, updated fixed-header scroll target and action-settle wait) | `node tests/extension-e2e-tests.js` | **41 passed**, 0 failed |
| Complete regression suite (all Node, CDP, browser, gallery, download runtime, extension suites) | See §19.3 commands plus updated counts above | All passed, 0 failed |

Two existing tests required narrow timing/scroll updates because the Home Feed toolbar moved from top-right to bottom-left:
- `tests/instagram-interaction-test.html` `__scrollVideoUnderHeader` now scrolls the actual overlay button under the fixed header rather than assuming the top-right corner, preserving the fixed-header occlusion safety assertion.
- `tests/extension-e2e-tests.js` scrolls the actual overlay button under the fixed header for the same reason and waits for the previous async Collect action to re-enable shared buttons before the next interaction (removes parallel-load timing race).

### 20.3 Runtime screenshot

- After screenshot: `docs/screenshots/home-feed/after/15-ig-home-feed-bottom-left-toolbar.png`
  - Shows Instagram Home Feed wide video with the Collect and Download toolbar anchored at the bottom-left inside the video, both buttons fully visible/inside bounds with consistent 12px left/bottom clearance, clear of the native overlay header/avatar/menu and preview thumbnail.
- Related updated after screenshots: `03-ig-feed-wide-with-native-header.png`, `03b-ig-feed-resized-video.png`, `04-ig-feed-narrow-multiple-visible.png` (IG bottom-left + vertical narrow stack preserved); `10-fb-feed-wide-with-native-header.png` and `12-fb-feed-narrow-multiple-visible.png` (Facebook top-right unchanged); `07-ig-dedicated-reel-baseline.png` (dedicated Instagram Reel top-right unchanged).
- Visual inspection confirmed no edge clipping/overlap, working hover/click hitboxes, bottom-left obstruction fallback avoiding native control, and preserved Facebook/dedicated Reel positioning.

**Final status for this adjustment:** `COMPLETED` for repository implementation and real unpacked Edge fixture verification (including screenshot inspection); live authenticated Instagram/Facebook Home Feed verification remains external/manual, and Facebook + dedicated Instagram Reel positioning were explicitly verified unchanged.

---

## 21. Phase 1 Publication Audit — Stabilization Recovery Point

### 21.1 Repository and diff audit

- **Repository:** `D:\Projects\Extentions\Media-Collector`
- **Branch:** `main` tracking `origin/main` at `5a25eb7` (`docs: comprehensively update README and platform documentation`); no remote divergence at audit time.
- **Remote:** `https://github.com/Elshafei-Mohamed/Image-Collector.git`
- **Intended uncommitted source changes:** `README.md`, `background.js`, `content.js`, `gallery.html`, `gallery.js`, `lib/media-identity-dom.js`, `manifest.json`, `page-extractor.js`, `style.css`, plus new `lib/download-paths.js`, `lib/download-service.js`, `lib/download-state.js`, `lib/overlay-geometry.js`.
- **Intended new documentation/evidence:** `docs/REGRESSION_INVESTIGATION_AND_STABILIZATION.md` and `docs/screenshots/home-feed/{before,after}/*.png`.
- **Regression tests:** `tests/*` remains gitignored per existing repository `.gitignore` (`tests/*`); the local workspace contains all regression fixtures/harnesses referenced in §15, §17, §18, §19, and §20. No tests were deleted, skipped, weakened, or removed. (Tracked code/documentation changes are committed; local test files remain intact in the working tree.)
- **Audit checks:** reviewed complete tracked diff and new files; no credentials, API tokens, cookies, or real secrets found in intended tracked changes. Test harnesses contain only an ephemeral self-signed fixture certificate for local HTTPS domain mapping (in gitignored tests); no real account credentials. No unrelated/generated source artifacts found. Screenshots are intended documentation evidence under `docs/screenshots/home-feed/`.
- **Stabilization work summarized in this checkpoint:**
  1. Centralized download service (`lib/download-service.js`), download paths (`lib/download-paths.js`), download state/lifecycle (`lib/download-state.js`), background reconciliation/fail-closed registration, Gallery state/retry/ZIP integration.
  2. Instagram/Facebook Home Feed video identity association fixes (URL path validation/reserved audio segments, video-associated link filtering, preserved conflict refusal) and regression fixtures.
  3. Gallery card redesign, responsive layout, fixed viewport-clamped quality menu, preserved preview/selection/download/retry/ZIP behavior.
  4. Geometry-driven overlay placement stability, protected native-control avoidance, geometry signature caching, scope mutation tracking, reparent/recycle handling, hover/click hitbox regression coverage.
  5. Instagram Home Feed bottom-left toolbar preference with 12px inset; Facebook and dedicated Instagram Reel top-right preservation.
  6. Documentation updates in README and this report; before/after real-extension screenshots under `docs/screenshots/home-feed/`.

### 21.2 Current platform status (manual vs automated vs untested)

| Platform | Automated tests | Manual testing status | Untested / limitations |
|---|---|---|---|
| **Instagram** | Pass — resolver, extractor, overlay geometry, browser fixtures, real unpacked Edge extension e2e, Home Feed e2e | **Manually tested and currently reliable in tested scenarios — estimated confidence approximately 90%** | Other live layouts/accounts/DOM drift, full platform coverage, touch/trackpad carousel edge cases |
| **Facebook** | Pass — resolver, extractor, browser/Reels fixtures, real unpacked Edge extension e2e, Home Feed e2e | **Manually tested and currently reliable in tested scenarios — estimated confidence approximately 90%** | Other live feed/reel variants and ongoing DOM changes |
| **TikTok** | Synthetic extractor fixtures pass + controlled Edge repro passes after fix | **PARTIAL:** root cause fixed (structural `xgplayer-container-<awemeId>` / `data-aweme-id` DOM evidence). No live authenticated TikTok verification. | See `docs/PLATFORM_VIDEO_COLLECTION_INVESTIGATION.md`. |
| **Threads** | Synthetic extractor fixtures pass + controlled Edge repro passes after fix | **PARTIAL:** root cause fixed (`/ajax/` ingestion + username-aware `/@user/post/<code>` refresh). No live authenticated Threads verification. | See investigation doc. |
| **LinkedIn** | Synthetic extractor fixtures pass + controlled Edge repro passes after fix | **PARTIAL:** root cause fixed (progressive MP4 `data-sources`/`progressiveStreams` + asset-id association; HLS preserved). No live authenticated LinkedIn verification. | See investigation doc. |
| **X / Twitter** | Synthetic extractor fixtures pass + controlled Edge repro passes after fix | **PARTIAL:** quoted-tweet same-article ownership filter removes false conflict; genuine conflicts still refused. No live authenticated X verification. | See investigation doc. |
| **Pinterest** | Synthetic extractor fixtures pass + controlled closeup repro passes | **BLOCKED/PARTIAL:** logged-out overlay obstruction root-caused live (full-viewport auth modal/scrim, fixed page chrome); no hit-testing escalation applied. Closeup identity path preserved; logged-in/feed-card verification unverified. | See investigation doc. |
| **Reddit** | Synthetic extractor fixtures pass | Prior manual testing reported video collection worked normally | Existing DASH/audio-rep/has_audio caveats remain |

Confidence estimates are owner-reported for tested scenarios only, not complete platform reliability. Automated fixtures are not a substitute for manual live-platform verification.

### 21.3 Verification before publication

Complete suite executed on the finalized stabilization source tree (Microsoft Edge 159.0.4402.78 for browser/real-extension suites):

- `node tests/media-utils.test.js` — **11 passed**
- `node tests/media-identity-resolver.test.js` — **28 passed**
- `node tests/background.test.js` — **passed**
- `node tests/extractor-test.js` — **all platform suites passed, FAILURES=0**
- `node tests/download-state.test.js` — **16 passed**
- `node tests/download-lifecycle.test.js` — **18 passed**
- `node tests/download-service.test.js` — **6 passed**
- `node tests/overlay-geometry.test.js` — **18 passed**
- `node tests/gallery-contract.test.js` — **9 passed**
- `node tests/facebook-reels-resolver.test.js` — **5 passed**
- `node tests/manifest-injection.test.js` — **4 passed**
- `node tests/instagram-browser-tests.js` — **48 passed**
- `node tests/facebook-browser-tests.js` — **17 passed**
- `node tests/cdp-run.js tests/overlay-dom-test.html 3500` — **12 PASS**
- `node tests/cdp-run.js tests/identity-dom-test.html 4000` — **20 PASS**
- `node tests/cdp-run.js tests/mux-test.html 15000` — **17 PASS**
- `node tests/gallery-layout-test.js` — **49 passed**
- `node tests/download-runtime.test.js` — **22 passed**
- `node tests/extension-e2e-tests.js` — **41 passed**
- `node tests/home-feed-e2e-tests.js --after` — **34 passed**

**Phase 1 publication status:** Intended stabilization source and documentation changes committed and pushed to `origin/main` as the recovery checkpoint (branch `main`; commit hash recorded in the Phase 2/5 documentation and final report). No force-push/history rewrite performed.
