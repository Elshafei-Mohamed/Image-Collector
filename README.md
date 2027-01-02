# Media Collector

A Chrome extension (Manifest V3) for collecting images and videos from web pages. Originally an image-only tool, it has evolved to support multi-signal media identity resolution for reliable video and image collection.

## Project Evolution

This extension began as an **image collection tool** supporting drag-and-drop capture and ZIP export. It has since evolved through three major stages:

1. **Image Collection** — Core drag-and-drop gallery with ZIP export, quality selection, and per-image metadata.
2. **Video Detection** — Extended detection to YouTube, Twitter, TikTok, Reddit, and other platforms using embedded JSON, network interception, and DOM analysis.
3. **Multi-Signal Media Identity Resolution** — A new resolver architecture that gathers independent evidence (DOM association, platform identifiers, page context, source URLs, metadata, and behavioral signals) to reliably identify the exact video the user intended to collect, rejecting ambiguous or conflicting candidates.

## Current Features

### Image Collection (Original Functionality)

- Drag-and-drop image capture into a floating collection area
- Gallery preview with selection controls
- Individual and bulk (ZIP) export
- Per-image metadata (source, duration, quality)
- Duplicate suppression across collection

### Video Detection and Collection

- Platform-specific extractors for: Instagram, Facebook, Threads, TikTok, X/Twitter, Reddit, Pinterest, LinkedIn
- Network request interception and embedded JSON scanning
- HLS/DASH manifest parsing with audio group binding
- Direct MP4/WEBM/TS download support
- AES-128 HLS decryption support (where available)
- Signed/session-bound CDN URL re-resolution via page-context fetch
- **See Platform Support Statuses section for current verification levels**

### Hover Actions, Download States, and Organized Downloads

- **Dual video hover actions** — each hovered `<video>` exposes **Collect** (add to gallery, state `Collected`, no download) and **Download** (add to gallery automatically, start the existing validated download pipeline, initially `Downloading`). Both use the existing media identity resolver and selection snapshot workflow; no selection or confidence rules were changed.
- **Download state model** — `Collected`, `Downloading`, `Downloaded`, `Failed`. Collection status (`collectionStatus: "collected"` / `collectedAt`) is stored separately from `downloadState`. Older gallery items without `downloadState` migrate to `Collected` without losing collection metadata.
- **Browser-confirmed completion** — an item becomes `Downloaded` only when the Chrome Downloads API reports `complete`; `interrupted` (including user cancellation) becomes `Failed` with the interruption reason. Service worker restarts reconcile persisted in-flight download operations through `chrome.downloads.search`.
- **Duplicate protection** — repeated clicks while `Downloading` or after `Downloaded` are rejected; a `Failed` item can be retried. If the browser does not return a download id (dispatch failure) or registration fails after dispatch, both gallery image and video branches mark the item `Failed` with the failure reason instead of leaving it `Downloading` or marking it `Downloaded`; the item remains retryable.
- **Organized download directory** — every extension download path (image, direct/hover video, retry, muxed video, two-file fallback, ZIP) goes through `lib/download-service.js` with relative Chrome Downloads paths under `Media Collector/`, `saveAs: false`, and `conflictAction: "uniquify"` (see Download Directory and File Organization below).
- **Local media overlay** — action overlays are mounted as shadow-root hosts inside the video's local parent container (never inside the `<video>` and never as a body-level fixed portal with a maximum z-index), so they scroll with the media and are covered by page headers/modals according to the site's stacking context. Coordinate hit-testing plus early window-capture handling lets action clicks work when a local transparent site overlay/link (e.g. Instagram/Facebook cards) is painted above the host, including inside fixed/sticky media viewers that contain the video, while fixed page headers/modals outside the media still take precedence. The same hit-testing drives the button hover/highlight state, so feedback still appears even when a transparent site layer sits above the low-z-index overlay, and it is suppressed when fixed page chrome occludes the overlay. Overlay actions are bound to the exact hovered video element.
- **Native header protection and geometry-based toolbar placement** — the overlay toolbar is pointer-transparent outside its actual Collect/Download buttons, and toolbar placement scores candidates against protected native regions in the same post/viewer (avatar, username, three-dot menu, native action buttons/links, header rows including headers floating over the video). The toolbar measures its natural horizontal and vertical sizes, switches to a vertical stack on narrow cards, stays inside the actual video bounds when possible, and hides itself (`mc-unplaced`) instead of covering native controls if no candidate fits clear. Overlay hit resolution rejects protected video points/elements and never pads button hitboxes; fixed/sticky page chrome, native video-area clicks, and site click layers continue to win outside the real button rectangles. Placement prefers top-right by default, with a scoped Instagram Home Feed bottom-left preference using a consistent 12px inset that preserves the same safe-placement fallback when bottom-left is obstructed; Facebook and dedicated Instagram Reel pages retain top-right placement.
- **Instagram carousel drag-and-drop** — Instagram post/carousel images are recognized as post media (excluding avatars, icons, thumbnails and unrelated images), made draggable on pointer interaction when Instagram sets `draggable="false"`/`-webkit-user-drag:none`, protected from the site's own drag-start cancellation, and dragged through the existing collector drop container. Post URL/ID and carousel slide index/count are preserved as metadata, full-size srcset/data-src assets are preferred, and duplicate slides are suppressed by the existing image duplicate check. A pointer-based drag fallback preserves the drag-to-collector interaction if native dragging is blocked.
- **Gallery UI** — cards are organized into two explicit sections: **Media Preview** (media/preview action, selection and remove controls) and **Information & Controls** (platform/source, title with 2-line clamp + tooltip, metadata tags, quality info, collection/download status chip, quality selector, and download/retry action). The responsive grid uses `minmax(min(100%, 248px), 1fr)`, `min-width: 0` constraints, wrapping metadata/tags, and truncation for long labels without hiding sections. The quality dropdown is rendered as a viewport-clamped fixed menu (flips upward and becomes scrollable only when needed); card hover transform is disabled while open so the menu is not clipped. Existing preview/lightbox, remove, selection/bulk actions, ZIP, filtering/sorting, metadata, quality selection/persistence, retry, and per-item state behavior are preserved.

### Media Identity Resolution (New)

The core innovation: a resolver that gathers **multiple independent evidence signals** and combines them to identify the exact media item the user intended, rather than simply selecting the newest, most active, or most visible candidate.

**Evidence Signal Groups:**

- **A. Platform-level media identity** — Video/clip/post/content IDs from platform-specific extractors
- **B. DOM element association** — Exact HTMLVideoElement identity, element ancestry, parent post container, stable references
- **C. Visibility and playback evidence** — Viewport visibility, intersection ratio, dimensions, playback state, current time, paused/playing state, ready state, duration
- **D. Network correlation** — Media requests, request IDs, tab/frame association, resource URL patterns, correlation with DOM elements
- **E. Page and content association** — Post identifiers, content container identifiers, permalinks, page context, parent-child relationships
- **F. Source and metadata matching** — Source URLs, normalized URLs, duration, dimensions, MIME type, metadata, stable URL relationships
- **G. Temporal correlation** — Supporting timing evidence only; never independent justification

**Confidence and Conflict Resolution:**

- **RESOLVED (high):** Top candidate score ≥ 50 with margin ≥ 15 over next candidate, or sole compatible candidate on single-video page with supporting evidence
- **NEEDS_EVIDENCE (medium):** Score ≥ 20 but below 50; one extractor refresh pass performed; additional evidence/resolution required
- **CONFLICT:** Conflicting strong identity evidence; competing candidates with similar confidence; pinned refresh candidate mismatch; all candidates hard-rejected
- **UNRESOLVED (low):** No compatible candidate found; no silent selection

**Key Design Principles:**

- Never select from a single signal (ID, visibility, recency, URL)
- Aggregate independent evidence groups, detect contradictions
- Build candidate groups representing the same logical media item
- Calculate confidence scores with clearly defined thresholds
- Detect contradictions and resolve conflicts rather than hiding them
- Never silently collect a different video than intended

## Platform Support Statuses

Critical: Distinguish between implemented, automated-tested, manually tested, and untested statuses. Automated tests/fixtures do not prove live-platform reliability.

| Platform        | Implemented | Automated Tests | Manual Testing / Current Status |
| --------------- | ----------- | --------------- | ------------------------------- |
| **Instagram**   | Yes | Yes - Node/DOM fixtures, page-injected browser fixtures, real unpacked-Edge extension fixtures | **Manually tested and currently reliable in the tested scenarios - estimated confidence approximately 90%.** Home Feed overlay placement, protected native controls, dedicated Reel top-right, carousel drag, and Home Feed identity association are covered by real-browser regression fixtures. Untested: other live layouts/DOM variants, account-specific UI changes, and full platform coverage. |
| **Facebook**    | Yes | Yes - Node/DOM fixtures, page-injected browser fixtures, real unpacked-Edge extension fixtures | **Manually tested and currently reliable in the tested scenarios - estimated confidence approximately 90%.** Home Feed identity association, overlay placement (top-right preserved), and Reels fixtures pass. Untested: other live feed/reel variants and platform DOM drift. |
| **TikTok**      | Yes - ladder extraction, signed-URL re-resolution | Yes - synthetic extractor fixtures + controlled Edge repro (xgplayer-container id evidence) | **PARTIAL.** Original failure root cause fixed in code (feed/player `xgplayer-container-<awemeId>` / `data-aweme-id` DOM identity evidence). Controlled Edge repro resolves the reported case. **No live authenticated TikTok manual verification in this session (BLOCKED).** |
| **Threads**     | Yes - reuses Instagram adapter patterns | Yes - synthetic extractor fixtures + controlled Edge repro (`/ajax/` ingestion, username-aware permalink refresh) | **PARTIAL.** Original failure root cause fixed in code. Controlled Edge repro resolves the reported case. **No live authenticated Threads manual verification in this session (BLOCKED).** |
| **LinkedIn**    | Yes - DOM data-sources, API adaptiveStreams/progressiveStreams | Yes - synthetic extractor fixtures + controlled Edge repro (progressive MP4 DOM/JSON) | **PARTIAL.** Original failure root cause fixed in code (progressive MP4 `data-sources`/`progressiveStreams` + asset-id association; existing HLS preserved). Controlled Edge repro resolves the reported case. **No live authenticated LinkedIn manual verification in this session (BLOCKED).** |
| **X / Twitter** | Yes - HLS master, mp4 fallback | Yes - synthetic extractor fixtures + controlled Edge repro (quoted-tweet false conflict) | **PARTIAL.** Original false-conflict root cause fixed in code (quoted-tweet nested-article status links excluded from outer tweet evidence; genuine conflicts still refused). Controlled Edge repro resolves the reported case. **No live authenticated X manual verification in this session (BLOCKED).** |
| **Pinterest**   | Yes - progressive MP4 preference over HLS | Yes - synthetic extractor fixtures + controlled closeup repro | **BLOCKED/PARTIAL.** Logged-out overlay obstruction was live-diagnosed in Edge: a full-viewport Pinterest auth modal/scrim sits above the page and is treated as fixed page chrome, so overlay hover/click is intentionally blocked (no z-index escalation applied). Closeup identity path remains intact in controlled tests; **logged-in/manual Pinterest verification is BLOCKED (no account).** |
| **Reddit**      | Yes - DASH manifest, has_audio handling, crosspost unwrapping | Yes - synthetic extractor fixtures | Prior manual testing reported video collection worked normally; not part of the current five-platform failure set. |

**Testing-evidence definitions:**

- **Automated-Tested** = Node/parser/resolver tests, synthetic page-injected browser fixtures, and/or real unpacked-extension tests using controlled fixtures.
- **Manually tested** = tested by the project owner on actual platform pages in a real browser. Confidence percentages reflect only the tested scenarios, not complete platform reliability.
- **Untested** = no live-platform verification has been completed for that scenario/platform.
- No platform is claimed 100% reliable. Live-site DOM/markup changes and untested page variants remain external risks.

**Current manual test results (project owner / this session):**

- **Facebook:** Reliable in tested scenarios (~90% estimated confidence) - unchanged from Phase 1 manual testing.
- **Instagram:** Reliable in tested scenarios (~90% estimated confidence) - unchanged from Phase 1 manual testing.
- **Reddit:** Video collection worked normally (prior manual report) - unchanged.
- **TikTok:** Original manual failure reproduced by controlled evidence; code fix applied; live authenticated manual verification **BLOCKED** this session.
- **Threads:** Original manual failure reproduced by controlled evidence; code fix applied; live authenticated manual verification **BLOCKED** this session.
- **LinkedIn:** Original manual failure reproduced by controlled evidence; code fix applied; live authenticated manual verification **BLOCKED** this session.
- **X (Twitter):** Original manual conflict reproduced by controlled evidence; code fix applied; live authenticated manual verification **BLOCKED** this session.
- **Pinterest:** Overlay obstruction root-caused live (logged-out auth modal/scrim blocks interaction by design). Logged-in/manual verification **BLOCKED** this session.

See docs/PLATFORM_VIDEO_COLLECTION_INVESTIGATION.md for per-platform evidence, root causes, external references, and verification limits.
## Media Identity Resolution Architecture

### Core Philosophy

Stop relying on a single detection signal. Aggregate independent evidence from multiple sources, detect contradictions, and refuse when ambiguity remains.

### Evidence Signal Groups (see detailed table in main doc)

### Resolver Architecture

- **Core Resolver** (`lib/media-identity-resolver.js`) — Pure module; handles candidate grouping, evidence evaluation, confidence scoring, conflict resolution, selection snapshot management
- **DOM Signal Collector** (`lib/media-identity-dom.js`) — Per-element state tracking, visibility computation, poster/URL capture, container detection
- **Platform Adapters** — `content.js` — Platform-specific extraction adapters supplying IDs and contextual evidence
- **Content Orchestrator** (`content.js`) — Parallel extractor + network candidate lookup; resolver invocation; visible failure/status messaging
- **Background Service Worker** (`background.js`) — Stable identity/snapshot persistence; duplicate suppression; late audio enrichment with tab/page guards; immutable metadata update guard

### Key Architectural Decisions

- **No single-signal selection** — Never "try Video ID → if unavailable use active video → if unavailable use latest network request"
- **Evidence aggregation** — Collect from multiple independent sources; normalize and associate with candidate identities
- **Conflict detection** — Explicitly detect and report contradictions rather than hiding behind aggregate scores
- **Immutable selection snapshots** — Collected identity is frozen; later DOM/network events cannot silently change it
- **Pinned refresh validation** — Re-resolution only succeeds if the refreshed identity matches the pinned collected identity; mismatch reported as conflict

### Confidence Thresholds

- **≥50 points:** RESOLVED (high confidence)
- **≥20 points:** NEEDS_EVIDENCE (medium confidence; one refresh pass performed)
- **<20 points:** UNRESOLVED (low confidence; no selection)

### Conflict Resolution Rules

- Conflicting strong DOM identity evidence → CONFLICT
- Competing candidates with similar confidence → CONFLICT
- Pinned refresh mismatch → CONFLICT
- All candidates hard-rejected → UNRESOLVED
- Sole compatible candidate on single-video page → RESOLVED (sole_compatible_candidate_single_video_page rule)

## Video Detection and Collection Workflow

1. **User clicks Collect or Download** on a hovered video element
2. **DOM snapshot captured** — element token, state, URLs, visibility, playback, container, media index/count, identity evidence, src history
3. **Parallel lookups** — Extractor lookup (page-context) + network candidate lookup (sniffer)
4. **Resolver invocation** — Core resolver with extractor candidates, network candidates, direct DOM candidate
5. **Status determination** — RESOLVED/NEEDS_EVIDENCE/CONFLICT/UNRESOLVED
6. **If RESOLVED:** Immutable selection snapshot stored; background `addImage` with full identity metadata (and `autoDownload: true` only for the Download action); gallery update
7. **If NEEDS_EVIDENCE:** One extractor refresh pass; re-resolve; if still medium, refuse collection
8. **If CONFLICT/UNRESOLVED:** Visible status message; no collection; console warning with diagnostics
9. **Collect vs Download:** Collect leaves the item `Collected`; Download queues the existing gallery preparation/download pipeline, marks it `Downloading`, and relies on `chrome.downloads.onChanged` for final `Downloaded`/`Failed` state.

## Download Directory and File Organization

All files initiated by Media Collector are routed through the centralized `lib/download-service.js`, which calls `chrome.downloads.download` with a path relative to the browser's download directory, `saveAs: false`, and `conflictAction: "uniquify"`:

```text
Downloads/
└── Media Collector/
    ├── Images/     # direct image downloads and single-item image exports
    ├── Videos/     # direct video downloads, retries, and explicit two-file mux fallback
    └── Archives/   # ZIP files generated by Download All / Download Selected
```

- Subfolders are created automatically by Chrome from the relative path (`Media Collector/Images/...`, `Media Collector/Videos/...`, `Media Collector/Archives/...`).
- Filenames are generated from available metadata (platform/source host, quality, optional title/caption, timestamp, short item id) and sanitized for invalid/reserved path characters (`<>:"/\|?*`, control chars, reserved Windows names, `..`).
- Valid extensions are preserved; `conflictAction: "uniquify"` prevents overwriting existing files if a name collision still occurs (Chrome appends a suffix).
- The gallery stores `downloadFilename` and `downloadRelativePath` on items when the download is registered, and keeps states synchronized with actual browser download results.
- Runtime download diagnostics are persisted in `chrome.storage.local` (`downloadDiagnostics`, last 100 entries) and available through the background message `getDownloadDiagnostics`. Each entry records: download type, item id(s), intended relative filename/folder, actual sanitized options passed to `chrome.downloads.download` (`filename`, `conflictAction`, `saveAs`, redacted URL), returned download id, actual `DownloadItem.filename` reported by `chrome.downloads.search`/`onCreated`/`onChanged`, lifecycle/browser state, and error. Raw signed media URLs, query strings and cookies are never logged; item `downloadActualFilename` is updated from browser-reported paths.
- The runtime test `tests/download-runtime.test.js` loads the unpacked extension in Edge, captures the actual options passed to `chrome.downloads.download`, downloads Image/Video/Archive test blobs, and asserts the real `DownloadItem.filename` and on-disk file location. It has produced paths such as `...\DownloadsTest\Media Collector\Images\...jpg`, `...\Videos\...mp4`, and `...\Archives\...zip`.
- Downloads started outside the extension are never touched.

**Chrome Downloads API limitations:** Chrome resolves the relative `filename` under the browser's configured default download location (and enterprise/user policy may change where that is). In the clean Edge runtime test profile (with `prompt_for_download=false`), `saveAs: false` + relative subfolder paths were honored with no file chooser. If a file chooser still appears in a real profile, inspect `chrome://settings/downloads` (“Ask where to save each file before downloading”), enterprise policy (`chrome://policy`), and other installed extensions (including any `chrome.downloads.onDeterminingFilename` handler); the extension itself has no `onDeterminingFilename` listener and cannot change those browser-level settings. Auto-created subfolders and uniquified names are subject to the browser's normal Downloads behavior.

## Download All / ZIP Selection Rules

- Includes `Collected` items that have not been downloaded.
- Includes `Failed` items for retry using the same pipeline (a failed item is never treated as downloaded).
- Excludes `Downloaded` items.
- Excludes `Downloading` items and never treats an in-progress download as completed.
- Deduplicates by item id, canonical media identity key, asset identity, and normalized media URL.
- Items are staged into the ZIP; failed fetch/preparation items are omitted from the archive. Gallery states change only after ZIP generation succeeds and Chrome successfully starts the archive download: included items move to `Downloading`, failed-to-prepare items move to `Failed`, and only browser confirmation (`complete`) moves included items to `Downloaded`. ZIP generation/start failures leave existing states untouched. A single eligible item keeps the existing direct-download behavior (saved in `Videos/` or `Images/`, not `Archives/`).

## Platform-Specific Extraction Adapters

**Implemented adapters exist in `page-extractor.js`** for all 8 platforms. Their actual verification status varies:

| Platform    | Extractor Adapter | Test Coverage / Current Status |
| ----------- | ----------------- | ------------------------------ |
| Instagram   | Yes — `buildMetaIgThreadsRecord`, `extractMetaObject` | Automated (synthetic + real unpacked-extension fixtures); manual tested reliable in tested scenarios (~90% confidence); other live layouts untested |
| Facebook    | Yes — `extractFacebookObject`, DASH manifest parsing | Automated (synthetic + real unpacked-extension fixtures); manual tested reliable in tested scenarios (~90% confidence); other live layouts untested |
| Threads     | Yes — reuses Instagram adapter patterns; DASH manifest | Automated (synthetic fixtures); manual live test fails with `No reliable video identity found for the selected element.` |
| TikTok      | Yes — `buildTikTokRecord`, bitrate ladder, signed URL re-resolution | Automated (synthetic fixtures); manual live test fails with `No reliable video identity found for the selected element.` |
| X / Twitter | Yes — `buildXMediaRecord`, HLS/master identification, mp4 fallback | Automated (synthetic fixtures); manual live test reports `Conflicting video identity evidence - refusing to collect the wrong video.` |
| Reddit      | Yes — `buildRedditRecord`, DASH manifest, crosspost unwrapping, `has_audio` handling | Automated (synthetic fixtures); prior manual test reported normal collection |
| Pinterest   | Yes — `buildPinterestRecord`, progressive MP4 preference over HLS | Automated (synthetic fixtures); manual testing incomplete — overlay/layer appears to obstruct toolbar hover/interaction |
| LinkedIn    | Yes — `extractM3u8Strings`, `linkedinUrnIds`, DOM data-sources, API adaptiveStreams | Automated (synthetic fixtures); manual live test fails with `No reliable video identity found for the selected element.` |

## Supported Media Types

- **Progressive MP4** — Direct download; no manifest parsing; `ftyp` box validation
- **HLS (.m3u8)** — Master + media playlist parsing; `EXT-X-MEDIA` group binding; `EXT-X-I-FRAME-STREAM-INF` rejected; AES-128 decryption supported
- **DASH (.mpd)** — Manifest parsing; `AdaptationSet`/`Representation` parsing; `EXT-X-BYTERANGE`; `SegmentList`/`SegmentURL` with byte ranges; AES-128 supported; single-file and multi-file representations
- **WebM** — Magic byte `0x1A 0x45 0xDF 0xA3` validation; direct download
- **TS (MPEG-2 Transport Stream)** — Sync byte `0x47` every 188 bytes; may be remuxed to MP4
- **Audio-only streams** — Detected via `has_audio` flag; may be muxed with video if video present
- **GIF/animated images** — Short duration + looping + no audio may classify as GIF; duration check applied

## Known Limitations

- **Platform support varies** — See Platform Support Statuses table; manual statuses currently: Instagram/Facebook reliable in tested scenarios (~90%), TikTok/Threads/LinkedIn unresolved identity error, X conflict refusal, Pinterest overlay obstruction/untested
- **TikTok signed URL expiry** — Extraction/re-resolution code exists, but manual video collection currently fails with `No reliable video identity found for the selected element.`
- **Reddit `has_audio` flag** — May not reflect actual track availability; DASH manifest may lack audio reps
- **Threads / TikTok / LinkedIn** — Synthetic extractor fixtures pass, but live/manual identity resolution currently returns `No reliable video identity found for the selected element.`; not fixed/verified on live pages
- **X (Twitter)** — Live/manual collection currently reports `Conflicting video identity evidence - refusing to collect the wrong video.`; conflict refusal is safe but identity association needs resolution
- **Pinterest** — Manual testing incomplete because an overlay/layer appears to obstruct toolbar buttons, making hover/interaction difficult; overlay obstruction and identity resolution still require investigation
- **Carousel children** — May share parent post identity; selection relies on duration/resolution/index; conflict reported if ambiguous
- **Live SPA DOM recycling** — Not fully tested against live feed recycling behavior
- **Cross-context isolation** — Content script world vs MAIN world isolation; message bridge used
- **No complete live browser verification for all platforms** — Instagram/Facebook are manually tested reliable in tested scenarios (~90% estimated confidence, not complete platform coverage); Reddit previously worked normally; remaining platforms have current manual failure/blocker status above and are covered only by automated fixtures
- **Overlay stacking depends on site stacking** — overlays use a modest local z-index (`3`) inside the media's local container so fixed/sticky headers and modals with higher stacking cover them; pages with unusually low header z-index or unusual stacking/`overflow` structures may still need site-specific verification.
- **Local transparent click layers** — when a site paints a transparent full-surface link/button layer above the video (Instagram/Facebook cards), the overlay uses coordinate hit-testing and early window-capture click handling to activate its actions and prevent that local layer's click/navigation. Fixed/sticky page chrome that does not contain the selected video still blocks interception, while fixed media-viewer containers that do contain the video are treated as local media context. A site window-level capture listener registered before the extension or unusual stacking/overlay patterns (such as the currently reported Pinterest obstruction) may still require live verification.
- **Instagram/Facebook live DOM variance** — overlay/identity behavior is validated with realistic fixtures and the real unpacked extension in Edge, plus manual testing reliable in tested scenarios (~90% estimated confidence); live DOM/class/UI changes beyond tested scenarios remain unverified.
- **Carousel drag fallback** — if Instagram completely prevents native dragstart, an extension-controlled pointer drag (mouse/pen, not touch) shows the existing drop container and completes on pointerup over it; synthetic pointer/drag events are tested, live Instagram behavior still needs manual confirmation.
- **Orphaned preparation state** — if the gallery tab is closed/crashes while preparing a video before a Chrome download is registered, browser/extension restart cleanup marks orphaned `Downloading` items `Failed`; a service worker suspension alone does not mark active gallery preparation failed.
- **ZIP state commit is browser-confirmation based** — included items become `Downloading` when the archive download starts and `Downloaded` only on `complete`; cancelling the archive marks those included items `Failed` (they remain retry-eligible).
- **Chrome download settings** — relative paths cannot override a user's configured download location or save-dialog/enterprise policy (see Download Directory section).
- **Automated tests vs live browser** — Node/CDP synthetic tests do not prove real Chrome/Edge behavior on live platforms; see Testing Commands and manual verification notes.

### Facebook Inline Reels Carousel Identity Scoping

On the Facebook homepage, Reel preview cards inside the horizontal Reels carousel showed hover Collect/Download actions but produced "Conflicting video identity evidence" because the generic container lookup could pick a broad `[data-pagelet]`/ancestor wrapper containing many Reels and gather multiple Reel link IDs as strong identity evidence for the selected video.

The Facebook DOM adapter now scopes identity evidence to the local media card/branch around the selected `<video>`: it stops before ancestors that mix multiple same-kind identities, ignores adjacent/hidden Reel video branches that do not share the selected branch's identity, and keeps page URL evidence for dedicated Reel/video pages. Genuine ambiguity (for example one container with two videos and two Reel links with no per-video association) still produces an explicit conflict refusal with the conflicting IDs in diagnostics. Global resolver thresholds, conflict rules, and validation were not changed.

This is verified by synthetic Node/Edge DOM fixtures; live Facebook homepage testing is still required because Facebook's markup changes frequently.

## Installation and Local Development

1. Ensure Chrome/Edge is updated to a recent version
2. Open `chrome://extensions` (or `edge://extensions`)
3. Turn on **Developer mode**
4. Select **Load unpacked** and choose the project folder containing `manifest.json`
5. If the browser asks for site access, grant the extension access to the website you want to use
6. Open or refresh a webpage containing the media you want to collect
7. Drag the video/image into the floating collection area
8. Open the gallery to review and collect

**Development:**

- No build step required (plain JS/HTML/CSS)
- After editing files: Reload the extension; refresh the test page; refresh the gallery tab
- Test suite: `node tests/media-utils.test.js`, `node tests/media-identity-resolver.test.js`, `node tests/background.test.js`, `node tests/extractor-test.js`, `node tests/download-state.test.js`, `node tests/download-lifecycle.test.js`, `node tests/download-service.test.js`, `node tests/overlay-geometry.test.js`, `node tests/gallery-contract.test.js`, `node tests/facebook-reels-resolver.test.js`, `node tests/manifest-injection.test.js`
- CDP (Chrome DevTools Protocol) tests: `node tests/cdp-run.js tests/<test-name>.html <timeout>` (e.g. `node tests/cdp-run.js tests/overlay-dom-test.html 3500`)
- Facebook homepage/Reels browser fixtures: `node tests/facebook-browser-tests.js`
- Instagram overlay + carousel drag browser fixtures: `node tests/instagram-browser-tests.js`
- Real extension runtime download verification (loads unpacked extension in Edge): `node tests/download-runtime.test.js`
- Real unpacked-extension end-to-end verification (isolated/MAIN world resolver, hover feedback, real Collect/Download clicks, native drag): `node tests/extension-e2e-tests.js`

## Extension Permissions

| Permission                        | Purpose                                                                                  |
| --------------------------------- | ---------------------------------------------------------------------------------------- |
| `storage`                         | Stores collected image/video records and download operations locally (`chrome.storage.local`) |
| `tabs`                            | Opens or checks the gallery tab; tracks page routes                                      |
| `downloads`                       | Downloads individual images/videos and ZIP archives via the Downloads API; tracks completion/failure/cancellation lifecycle; relative `Media Collector/...` paths and `conflictAction: "uniquify"` |
| `webRequest`                      | Intercepts network requests; sniffs media requests; enables platform-specific extraction |
| `activeTab`                       | Simplifies access to the current tab                                                     |
| `host_permissions` [`<all_urls>`] | Required for platform-specific extractors to run on all domains                          |

**Note:** The extension does NOT read/write to `chrome.storage.sync`; it uses `chrome.storage.local`. Collected media is persisted across sessions via `chrome.storage.local`.

## Project Architecture

### Core Files

- `manifest.json` — MV3 extension definition, permissions, scripts, icons
- `content.js` — Content script (isolated world); DOM collector, platform adapters, resolver orchestration, dual hover action overlay mounted in the video's local container
- `background.js` — Service worker; resolver/download-state imports; `getMediaCandidates`; duplicate suppression; late-audio enrichment; immutable metadata update guard; download lifecycle tracking via `chrome.downloads.onChanged`/`search`, persisted download operations, migration of legacy gallery items
- `page-extractor.js` — Main-world site extractor (injects at `document_start`); platform-specific extractors; network sniffing; candidate generation
- `gallery.html` + `gallery.js` — Gallery UI; download state chips/actions; lifecycle-coordinated direct downloads; state-aware ZIP export; selection; preview; identity snapshot
- `popup.html` + `popup.js` — Small toolbar; detected videos with metadata badges

### Lib Files

- `lib/media-utils.js` — HLS/DASH parsing, manifest validation, magic-byte checks, utility functions
- `lib/media-identity-resolver.js` — Core resolver (pure Node module); candidate grouping, evidence evaluation, confidence scoring, conflict resolution, selection snapshot
- `lib/media-identity-dom.js` — DOM signal collector; element state tracking; visibility computation; poster/URL capture; container detection
- `lib/download-state.js` — Shared download state constants/transitions, legacy migration, ZIP selection/deduplication, lifecycle outcome finalization
- `lib/download-paths.js` — `Downloads/Media Collector/{Images,Videos,Archives}` relative paths, filename sanitization, metadata-based names, collision-safe settings
- `lib/download-service.js` — Centralized `chrome.downloads.download` service; validates relative paths, enforces `saveAs: false` and `conflictAction: "uniquify"` for every entry point
- `lib/overlay-geometry.js` — Local overlay host selection, absolute-position computation relative to offset parent, viewport visibility and modest local z-index

### Test Files

- `tests/media-utils.test.js` — 11 unit tests (parser/validation)
- `tests/media-identity-resolver.test.js` — 28 unit tests (resolver logic, identity, snapshots, conflicts)
- `tests/background.test.js` — Background service worker tests; snapshot/metadata persistence; duplicate suppression; audio enrichment; `getMediaCandidates`
- `tests/extractor-test.js` — Platform extractor synthetic fixtures (Instagram/Facebook/Threads/TikTok/X/Pinterest/LinkedIn/Reddit)
- `tests/download-state.test.js` — Download states, migration, transitions, ZIP selection/exclusion/dedupe, lifecycle finalization, directory/path/filename rules
- `tests/download-lifecycle.test.js` — Background lifecycle: Collect vs Download, browser-confirmed completion, interruption/cancel, retries, duplicate prevention, ZIP registration, SW restart reconciliation, legacy migration, image regression
- `tests/overlay-geometry.test.js` — Local overlay host/positioning, scroll behavior, viewport hiding, modest z-index, geometry-driven hover state, protected-native-region toolbar placement/vertical fallback/unplaceable safety and implementation contract
- `tests/manifest-injection.test.js` — Manifest guard: resolver loaded in both worlds exactly once and isolated entry kept out of the MAIN `document_start` batch that Chromium deduplicates across worlds
- `tests/overlay-dom-test.html` — Real-browser DOM/CDP test: local mount, shadow actions, scrolling, fixed-header stacking, click isolation, dynamic DOM cleanup, Collect/Download payload flags
- `tests/gallery-contract.test.js` — Gallery state UI, preserved preview/scaling, organized download targets, ZIP state-commit ordering, duplicate-download guards, registration-failure fail-closed handling for both image/video branches, redesigned card sections, responsive grid constraints and fixed viewport quality menu contract
- `tests/gallery-layout-test.js` — Headless Edge layout/interaction harness serving the real gallery page and modules with a mock runtime: 40 representative items (full/missing/long metadata, all states, image/video, large collection), four viewport widths through layout/overflow/clipping/alignment/section assertions, quality menu viewport placement and quality persistence, preview/lightbox, selection/bulk, download/retry, remove and minimum target size; `--snapshot` prints layout metrics for before/after evidence (`tests/gallery-layout-before.txt`, `tests/gallery-layout-after.txt`)
- `tests/download-service.test.js` — Centralized download options/audit across every download entry point (`saveAs:false`, `uniquify`, Media Collector subfolders, no anchor/legacy downloads, redacted runtime diagnostics)
- `tests/download-runtime.test.js` — Loads the unpacked extension in real Edge; verifies runtime options passed to `chrome.downloads.download`, actual `DownloadItem.filename` under `Media Collector/{Images,Videos,Archives}`, on-disk files, and background diagnostics
- `tests/extension-e2e-tests.js` — Loads the unpacked extension in real Edge on HTTPS fixtures mapped to instagram.com/facebook.com; verifies resolver presence in both MAIN and isolated worlds, the `postMessage` extractor lookup bridge, hover highlight under covering local layers and fixed-header suppression, real Collect/Download clicks reaching background storage, native Instagram header avatar/username/menu protection and overlaid-header relocation/narrow-card stacking, Facebook hover/collect, and native Instagram image drag-and-drop with highest variant + metadata
- `tests/home-feed-e2e-tests.js` — Real unpacked Edge extension Home Feed verification with screenshots: toolbar stability across dynamic controls, protected native control avoidance, scroll/resize/layout-shift/reparenting, Instagram Home Feed bottom-left 12px placement and clearance, Facebook/dedicated Reel top-right preservation, Home Feed identity association, competing candidates, conflict refusal, Collect/Download lifecycle; run with `node tests/home-feed-e2e-tests.js --after`
- `tests/instagram-browser-tests.js` + `tests/instagram-interaction-test.html` + `tests/generic-drag-test.html` — Headless Edge real-click Instagram overlay tests (feed cards, Reel preview, dedicated fixed Reel viewer, multiple videos, fixed header, window capture, native header control clicks, overlaid-header toolbar relocation/hover/native-layer clicks, unplaceable toolbar hiding, narrow-card vertical stacking) and carousel drag tests (active/inactive/lazy slides, full-size asset choice, post/slide metadata, duplicates, avatar exclusion, pointer fallback, generic drag regression)
- `tests/facebook-reels-resolver.test.js` — Facebook Reel conflicting/non-conflicting evidence resolution and refusal safety
- `tests/facebook-browser-tests.js` + `tests/facebook-homepage-overlay-test.html` + `tests/facebook-reels-test.html` — Headless Edge real-click Facebook homepage overlay tests (covering click layer, multiple cards, fixed header, capture stop) and Facebook Reels slider identity fixtures
- `tests/identity-dom-test.html` — DOM collector integration tests (single/multi-video, visibility, replacement, pointer hit testing)
- `tests/content-integration-test.html` — End-to-end content integration tests (selection, snapshot immutability, identity preservation)

### Testing Commands

| Test Type                 | Command                                                          |
| ------------------------- | ---------------------------------------------------------------- |
| Media utils suite         | `node tests/media-utils.test.js`                                 |
| Resolver unit/regression  | `node tests/media-identity-resolver.test.js`                     |
| Background identity       | `node tests/background.test.js`                                  |
| Platform extractor suites | `node tests/extractor-test.js`                                   |
| Download state/path suite | `node tests/download-state.test.js`                              |
| Download service audit    | `node tests/download-service.test.js`                            |
| Download lifecycle suite  | `node tests/download-lifecycle.test.js`                          |
| Real download runtime     | `node tests/download-runtime.test.js`                            |
| Real extension e2e        | `node tests/extension-e2e-tests.js`                              |
| Real Home Feed e2e        | `node tests/home-feed-e2e-tests.js --after`                      |
| Manifest injection guard  | `node tests/manifest-injection.test.js`                          |
| Overlay geometry suite    | `node tests/overlay-geometry.test.js`                            |
| Gallery contract suite    | `node tests/gallery-contract.test.js`                            |
| Gallery layout/interaction| `node tests/gallery-layout-test.js`                              |
| Facebook Reels resolver   | `node tests/facebook-reels-resolver.test.js`                     |
| Facebook browser fixtures | `node tests/facebook-browser-tests.js`                           |
| Instagram browser fixtures| `node tests/instagram-browser-tests.js`                          |
| Overlay DOM/browser (CDP) | `node tests/cdp-run.js tests/overlay-dom-test.html 3500`         |
| DOM collector (CDP)       | `node tests/cdp-run.js tests/identity-dom-test.html 4000`        |
| Mux/pipeline              | `node tests/cdp-run.js tests/mux-test.html 15000`                |
| Integration (content)     | Included in extractor-test `integration` route                   |

**Test Scope:**

- Automated (Node synthetic): resolver/parser/background/download lifecycle/state/path/geometry/gallery-contract suites + platform extractor fixtures
- Automated (headless Edge/Chromium DOM): content integration and overlay DOM/stacking/scroll tests
- **Manual status (project owner):** Instagram/Facebook reliable in tested scenarios (~90% estimated confidence); Reddit previously worked normally; TikTok/Threads/LinkedIn report `No reliable video identity found for the selected element.`; X reports `Conflicting video identity evidence - refusing to collect the wrong video.`; Pinterest not fully tested due to overlay/layer toolbar obstruction
- **Automated status:** Instagram, Facebook, overlay geometry, identity resolver, download service/lifecycle, extension e2e, and Home Feed browser fixtures pass; platform extractor fixtures for all platforms pass
- **Still needs manual Chrome/Edge verification:** live authenticated Instagram/Facebook DOM behavior beyond tested scenarios, Pinterest toolbar obstruction and identity, TikTok/Threads/LinkedIn identity resolution, X conflict/association, real Chrome/Edge download behavior in the user's own profile/settings, and cross-platform visual checks

## Known Issues and Future Development

### Current Known Issues

- **TikTok / Threads / LinkedIn:** Manual video collection currently fails with `No reliable video identity found for the selected element.` Automated extractor fixtures pass but do not establish live identity association.
- **X / Twitter:** Manual video collection currently reports `Conflicting video identity evidence - refusing to collect the wrong video.` Conflict refusal is preserved; live video-to-post association remains unresolved.
- **Reddit:** `has_audio` flag may not reflect actual track availability; DASH audio rep availability variable; crosspost unwrapping works; prior manual testing worked normally.
- **Pinterest:** Manual testing not fully completed — an overlay/layer appears to obstruct toolbar buttons, making hover/interaction difficult; identity resolution behavior on live pages still needs evaluation. HLS fallback only; no explicit audio verification.
- **LinkedIn:** DOM data-sources and API adaptiveStreams pass synthetic fixtures; manual live collection currently fails with `No reliable video identity found for the selected element.`
- **Facebook Inline Reels carousel previews:** local container/branch scoping and synthetic Facebook homepage overlay interaction tests are implemented; live Facebook verification is still required because homepage card markup and click layers change frequently. Genuine ambiguous evidence remains refused rather than guessed; confidence thresholds/validation were not weakened. See the Facebook Inline Reels Carousel Identity Scoping section above.
- **Instagram/Facebook overlay/carousel/identity stabilization:** local overlay click interception (including fixed Reel viewers and covering click layers), native header/control protection, geometry-based safe toolbar placement (Instagram Home Feed bottom-left with 12px inset; Facebook and dedicated Instagram Reel top-right), narrow-card vertical stacking, Home Feed identity association, and carousel drag support are implemented and verified with realistic Edge fixtures plus the real unpacked extension in headless Edge, and manually tested reliable in tested scenarios (~90% estimated confidence). Other live DOM/class changes remain untested.
- **Downloads in an existing Chrome/Edge profile:** clean-profile runtime tests verify `Media Collector/{Images,Videos,Archives}` with `saveAs:false`/`uniquify`, but a user's existing profile may still override paths via browser settings, policy, or another extension registering `chrome.downloads.onDeterminingFilename`; inspect `chrome.storage.local.downloadDiagnostics` (requested options vs actual filename) and the manual checks in `docs/REGRESSION_INVESTIGATION_AND_STABILIZATION.md` §15.4/§18.

### Roadmap (Planned but Not Yet Implemented)

- Live browser verification on all platforms
- Additional platform adapter updates for changing DOM structures
- Enhanced temporal/temporal correlation with request-level detail
- Integration with real browser extension session (not just synthetic fixtures)
- Gallery UI enhancements for identity display
- Optional external library consideration (yt-dlp extractors) if resolver limitations persist

---
