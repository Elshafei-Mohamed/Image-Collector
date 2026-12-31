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

Critical: Distinguish between implemented, tested, and verified statuses.

| Platform | Implemented | Automated-Tested | Live-Verified | Partial | Not Working |
|----------|-------------|------------------|---------------|---------|-------------|
| **Facebook** | Yes | Yes (synthetic fixtures) | Yes (manual testing) | — | — |
| **Instagram** | Yes | Yes (synthetic fixtures) | Yes (manual testing) | — | — |
| **Threads** | Yes | Yes (synthetic fixtures) | Yes (manual testing) | — | — |
| **TikTok** | Yes (ladder extraction, signed URL re-resolution) | Yes (synthetic fixtures) | Partial (signed URL expiry handled; HTML/challenge detection added) | — | — |
| **X / Twitter** | Yes (HLS master, mp4 fallback) | Yes (synthetic fixtures) | Partial (HLS/master identification; fallback variant) | — | — |
| **Reddit** | Yes (DASH manifest, has_audio handling, crosspost unwrapping) | Yes (synthetic fixtures) | Partial (has_audio flag reliability; DASH audio rep availability) | — | — |
| **Pinterest** | Yes (progressive MP4 preference over HLS) | Yes (synthetic fixtures) | — | — | — |
| **LinkedIn** | Yes (DOM data-sources, API adaptiveStreams) | Yes (synthetic fixtures) | — | — | — |

**Important:** "Live-Verified" means manually tested on the actual website in a real browser. "Automated-Tested" means covered by synthetic fixture tests. "Implemented" means the extraction adapter and resolver logic exist in the codebase.

**Known Manual Test Results (provided by project owner):**
- **Facebook:** Video collection worked normally
- **Instagram:** Video collection worked normally  
- **Reddit:** Video collection worked normally
- **All other tested platforms:** "No reliable video identity found for the selected element."

**Important:** These results mean the identity-resolution workflow could not reliably identify a video on those platforms — not that the entire platform is unsupported. The platform-specific extractors exist and extract data; the resolver may return "unresolved" when insufficient evidence ties the media to the selected element.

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

1. **User clicks Collect** on a video element
2. **DOM snapshot captured** — element token, state, URLs, visibility, playback, container, media index/count, identity evidence, src history
3. **Parallel lookups** — Extractor lookup (page-context) + network candidate lookup (sniffer)
4. **Resolver invocation** — Core resolver with extractor candidates, network candidates, direct DOM candidate
5. **Status determination** — RESOLVED/NEEDS_EVIDENCE/CONFLICT/UNRESOLVED
6. **If RESOLVED:** Immutable selection snapshot stored; background `addImage` with full identity metadata; gallery update
7. **If NEEDS_EVIDENCE:** One extractor refresh pass; re-resolve; if still medium, refuse collection
8. **If CONFLICT/UNRESOLVED:** Visible status message; no collection; console warning with diagnostics

## Platform-Specific Extraction Adapters

**Implemented adapters exist in `page-extractor.js`** for all 8 platforms. Their actual verification status varies:

| Platform | Extractor Adapter | Test Coverage |
|----------|----------------|---------------|
| Instagram | Yes — `buildMetaIgThreadsRecord`, `extractMetaObject` | Automated (synthetic fixtures + live manual: "video collection worked normally") |
| Facebook | Yes — `extractFacebookObject`, DASH manifest parsing | Automated (synthetic fixtures) + Live-verified |
| Threads | Yes — reuses Instagram adapter patterns; DASH manifest | Automated (synthetic fixtures) + Live-verified |
| TikTok | Yes — `buildTikTokRecord`, bitrate ladder, signed URL re-resolution | Automated (synthetic fixtures) + Partial (HTML/challenge detection added; signed URL expiry handled) |
| X / Twitter | Yes — `buildXMediaRecord`, HLS/master identification, mp4 fallback | Automated (synthetic fixtures) + Partial (HLS/master id; fallback variant) |
| Reddit | Yes — `buildRedditRecord`, DASH manifest, crosspost unwrapping, `has_audio` handling | Automated (synthetic fixtures) + Partial (has_audio flag reliability; DASH audio rep availability) |
| Pinterest | Yes — `buildPinterestRecord`, progressive MP4 preference over HLS | Automated (synthetic fixtures) | — |
| LinkedIn | Yes — `extractM3u8Strings`, `linkedinUrnIds`, DOM data-sources, API adaptiveStreams | Automated (synthetic fixtures) | — |

## Supported Media Types

- **Progressive MP4** — Direct download; no manifest parsing; `ftyp` box validation
- **HLS (.m3u8)** — Master + media playlist parsing; `EXT-X-MEDIA` group binding; `EXT-X-I-FRAME-STREAM-INF` rejected; AES-128 decryption supported
- **DASH (.mpd)** — Manifest parsing; `AdaptationSet`/`Representation` parsing; `EXT-X-BYTERANGE`; `SegmentList`/`SegmentURL` with byte ranges; AES-128 supported; single-file and multi-file representations
- **WebM** — Magic byte `0x1A 0x45 0xDF 0xA3` validation; direct download
- **TS (MPEG-2 Transport Stream)** — Sync byte `0x47` every 188 bytes; may be remuxed to MP4
- **Audio-only streams** — Detected via `has_audio` flag; may be muxed with video if video present
- **GIF/animated images** — Short duration + looping + no audio may classify as GIF; duration check applied

## Known Limitations

- **Platform support varies** — See Platform Support Statuses table
- **TikTok signed URL expiry** — Handled via page-context re-resolution; HTML/challenge detection added
- **Reddit `has_audio` flag** — May not reflect actual track availability; DASH manifest may lack audio reps
- **Carousel children** — May share parent post identity; selection relies on duration/resolution/index; conflict reported if ambiguous
- **Live SPA DOM recycling** — Not fully tested against live feed recycling behavior
- **Cross-context isolation** — Content script world vs MAIN world isolation; message bridge used
- **Live SPA DOM recycling** — Not fully tested against live feed recycling behavior
- **No live browser verification for all platforms** — Only Facebook/Instagram/Reddit manually verified; others tested via synthetic fixtures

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
- Test suite: `node tests/media-utils.test.js`, `node tests/media-identity-resolver.test.js`, `node tests/background.test.js`, `node tests/extractor-test.js`
- CDP (Chrome DevTools Protocol) tests: `node tests/cdp-run.js tests/<test-name>.html <timeout>`

## Extension Permissions

| Permission | Purpose |
|------------|---------|
| `storage` | Stores collected image/video records locally in the browser |
| `tabs` | Opens or checks the gallery tab; tracks page routes |
| `downloads` | Downloads individual images/video via the browser downloads API |
| `webRequest` | Intercepts network requests; sniffs media requests; enables platform-specific extraction |
| `activeTab` | Simplifies access to the current tab |
| `host_permissions` [`<all_urls>`] | Required for platform-specific extractors to run on all domains |

**Note:** The extension does NOT read/write to `chrome.storage.sync`; it uses `chrome.storage.local`. Collected media is persisted across sessions via `chrome.storage.local`.

## Project Architecture

### Core Files
- `manifest.json` — MV3 extension definition, permissions, scripts, icons
- `content.js` — Content script (MAIN world); DOM collector, platform adapters, resolver orchestration, overlay click handler
- `background.js` — Service worker; resolver import; `getMediaCandidates`; duplicate suppression; late-audio enrichment; immutable metadata update guard
- `page-extractor.js` — Main-world site extractor (injects at `document_start`); platform-specific extractors; network sniffing; candidate generation
- `gallery.html` + `gallery.js` — Gallery UI; ZIP export; selection; preview; identity snapshot
- `popup.html` + `popup.js` — Small toolbar; detected videos with metadata badges

### Lib Files
- `lib/media-utils.js` — HLS/DASH parsing, manifest validation, magic-byte checks, utility functions
- `lib/media-identity-resolver.js` — Core resolver (pure Node module); candidate grouping, evidence evaluation, confidence scoring, conflict resolution, selection snapshot
- `lib/media-identity-dom.js` — DOM signal collector; element state tracking; visibility computation; poster/URL capture; container detection

### Test Files
- `tests/media-utils.test.js` — 11 unit tests (parser/validation)
- `tests/media-identity-resolver.test.js` — 28 unit tests (resolver logic, identity, snapshots, conflicts)
- `tests/background.test.js` — Background service worker tests; snapshot/metadata persistence; duplicate suppression; audio enrichment; `getMediaCandidates`
- `tests/extractor-test.js` — Platform extractor synthetic fixtures (Instagram/Facebook/Threads/TikTok/X/Pinterest/LinkedIn/Reddit)
- `tests/identity-dom-test.html` — DOM collector integration tests (single/multi-video, visibility, replacement, pointer hit testing)
- `tests/content-integration-test.html` — End-to-end content integration tests (selection, snapshot immutability, identity preservation)

### Testing Commands

| Test Type | Command |
|-----------|---------|
| Media utils suite | `node tests/media-utils.test.js` |
| Resolver unit/regression | `node tests/media-identity-resolver.test.js` |
| Background identity | `node tests/background.test.js` |
| Platform extractor suites | `node tests/extractor-test.js` |
| DOM collector (CDP) | `node tests/cdp-run.js tests/identity-dom-test.html 4000` |
| Mux/pipeline | `node tests/cdp-run.js tests/mux-test.html 15000` |
| Integration (content) | Included in extractor-test `integration` route |

**Test Scope:**
- Synthetic fixtures (automated): 28 resolver tests + platform extractor suites
- Live-verified: Facebook/Instagram/Reddit video collection (manual)
- Not tested: Live browser extension session with real accounts on all platforms

## Known Issues and Future Development

### Current Known Issues
- **TikTok:** Signed URL expiry handled via re-resolution; HTML/challenge detection added; ladder selection stability verified synthetically
- **Reddit:** `has_audio` flag may not reflect actual track availability; DASH audio rep availability variable; crosspost unwrapping works
- **Pinterest:** HLS fallback only; no explicit audio verification
- **LinkedIn:** DOM data-sources and API adaptiveStreams verified synthetically; live verification pending
- **All other platforms:** "No reliable video identity found" per manual testing — extractors exist but resolver cannot establish reliable identity without live verification

### Roadmap (Planned but Not Yet Implemented)
- Live browser verification on all platforms
- Additional platform adapter updates for changing DOM structures
- Enhanced temporal/temporal correlation with request-level detail
- Integration with real browser extension session (not just synthetic fixtures)
- Gallery UI enhancements for identity display
- Optional external library consideration (yt-dlp extractors) if resolver limitations persist

---