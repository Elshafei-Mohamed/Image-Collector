# Platform Video Collection Investigation — TikTok, Threads, LinkedIn, X, Pinterest

> **Phase status (Phase 2):** Investigation document created **before** any repository source repair. All reproductions below were run against the unmodified tree at commit `7a350b2` (Phase 1 stabilization checkpoint). Each platform section records: reported failure, reproduction evidence, actual execution path, root cause, external research with sources, verified facts vs assumptions vs blocked items, proposed minimal fix, risks/safety constraints, regression test plan, and investigation status. Phase 3 implementation status is appended in the "Implementation status" section at the end.
>
> **Reproduction environment:** Microsoft Edge 159.0.4402.78 (real browser; Chrome not installed), controlled HTTPS/HTTP fixtures with `--host-resolver-rules` domain mapping injecting the real `lib/*.js` + `page-extractor.js` + `content.js` sources (`tests/tmp-platform-repro.js`, local only, removed before commit), plus live public-page diagnostics for Pinterest via CDP on real `www.pinterest.com` pages without signing in.

---

## 0. Summary of results

| Platform | Reported symptom | Confirmed root cause (code-path + runtime evidence) | Investigation status |
|---|---|---|---|
| **TikTok** | `No reliable video identity found for the selected element.` | Feed card `<video>` carries no `data-video-id`/`data-item-id` and no `/video/\d+` link anywhere in the local container; the only stable ID lives in the player container element id `xgplayer-container-<awemeId>` (and `data-aweme-id` on some layouts). With no DOM identity, the extractor lookup key is `null`, so `findCandidates()` returns nothing even though the recommend-list JSON was already indexed. | `COMPLETED` (controlled fixture + live-blocked note) |
| **Threads** | `No reliable video identity found for the selected element.` | DOM association works (post code link found), but (a) Threads serves media only via `/ajax/...` fetches which `shouldInspectUrl('threads')` does not intercept (`graphql|/api/|\.json` only), and (b) the refresh fallback fetches `https://www.threads.net/post/<code>` which is not a real Threads permalink shape (real shape is `/@<user>/post/<code>`), so it 404s/returns a shell and no candidate is ever indexed. | `COMPLETED` (controlled fixture; live auth-blocked) |
| **LinkedIn** | `No reliable video identity found for the selected element.` | The extractor only records `.m3u8` URLs: (a) `buildLinkedInRecordFromObject` runs on `progressiveStreams` objects but `extractM3u8Strings` returns nothing when the payload only has progressive MP4 `dms.licdn.com/playlist/vid/.../mp4-720p...` URLs, and (b) `scanLinkedInDom`'s `extractUrlsFromAttrs` only matches `.m3u8` inside `data-sources`, so DOM `data-sources` with MP4 entries is dropped. Result: `findCandidates()` is empty → `unresolved`. | `COMPLETED` (controlled fixture; live auth-blocked) |
| **X / Twitter** | `Conflicting video identity evidence — refusing to collect the wrong video.` | The X adapter collects **every** `/status/(\d+)` link inside the tweet `<article>`, including the quoted tweet's own permalink inside the nested `<article>`. Two strong post IDs (outer + quoted) trip the resolver's global `conflicting_dom_identity_evidence` rule — a false conflict; the safety system works, the evidence collection is too broad. | `COMPLETED` (controlled fixture; live auth-blocked) |
| **Pinterest (overlay obstruction)** | Overlay/layer obstructs toolbar hover/interaction. | On logged-out sessions Pinterest renders a genuine full-viewport login modal — `div[aria-label="modal"][role="dialog"][aria-modal="true"]` (fixed) inside a `position:fixed; z-index:10001` scrim covering the whole viewport, above the local overlay host. `isFixedOrStickyPageChrome()` classifies it as fixed page chrome (it does not contain the video), so `resolveOverlayActionAtPoint()` correctly refuses hover/click — **intended** "page chrome wins" behavior, but it makes collection impossible on logged-out pages. Verified live: with the modal's `pointer-events` disabled via CDP, the same page's overlay hover/hit-testing/click all work (`hit: "collect"`, `is-hover` applied, button highlighted). Logged-in behavior could not be verified (no account). | `COMPLETED` for logged-out root cause; logged-in verification `BLOCKED` |
| **Pinterest (identity)** | (Secondary) identity resolution untested/unresolved. | Closeup pin pages expose strong DOM identity (`/pin/<id>/repin/` container link + page URL) so the pipeline can resolve once extractor data is present. Masonry feed/search cards contain **no** `/pin/` links or pin-id attributes at all in the live DOM (`gated-pin-rep`/`gated-pin-video` structure), so feed-card identity has no DOM anchor; only poster-URL matching could associate them (candidate future enhancement, not implemented in this phase). | `COMPLETED` (closeup path verified live); feed-card association documented as a limitation |

Confidence thresholds, conflict rules, and the resolver core were **not** weakened anywhere in this investigation, and no fix may weaken them (constraint restated in each platform's safety section).

---

## 1. TikTok

### 1.1 Reported failure
Manual testing reports `No reliable video identity found for the selected element.` on live TikTok feed/video pages.

### 1.2 Reproduction evidence (controlled fixture)
Fixture (`tests/tmp-platform-repro.js`, tiktok case) reproduces the real 2025/2026 feed DOM shape:
`article > [data-e2e="recommend-list-item-container"] > div.xgplayer-container.tiktok-web-player#xgplayer-container-7234567890123456789 > video(blob:)`, no `/video/\d+` links, no `data-video-id`/`data-item-id`, plus `__UNIVERSAL_DATA_FOR_REHYDRATION__` embedded JSON with `webapp.recommend-list.itemList[0] = {id: '7234567890123456789', video: {bitrateInfo: [...]}}`.

Actual run output (unmodified sources):
```json
{"evidence":[],"status":"unresolved","reason":"No reliable video identity found for the selected element.","candidates":[]}
```
The embedded recommend-list JSON **was** parsed and indexed (`buildTikTokRecord` handles `bitrateInfo` ladders — synthetic extractor suite passes), but no candidate is ever looked up because the lookup key is `null`.

### 1.3 Actual execution path
1. `snapshotVideo(video, {platform:'tiktok'})` → `extractIdentityEvidence` runs the TikTok adapter:
   - `extractFromAttributes`: only `data-video-id` / `data-item-id` (absent on the live feed card).
   - `extractFromLinks`: only `a[href*="/video/\d+"]` (absent — the feed card uses `data-e2e` buttons and a player container, no anchor).
   - → `identityEvidence: []`.
2. `pickPrimaryIdentityEvidence` → `null` → `primaryId = null`.
3. `lookupPageExtractor({id: null, ...})` → `handleLookup` → `findCandidates('tiktok', null)` → `candidateKeyVariants` returns `[]` → no candidates even though `mediaIndex` contains the record keyed `tiktok:7234567890123456789`.
4. `refreshForPlatform('tiktok', null)` → `sid=''` → returns `{ok:false}` without fetching (`/api/item/detail/?itemId=` needs the id).
5. Resolver receives zero candidates → `UNRESOLVED`.

### 1.4 Root cause (verified)
The TikTok DOM adapter has no rule for the one identity signal the live feed card actually exposes: the player container element id `xgplayer-container-<awemeId>` (and, on other layouts, `data-aweme-id` ancestor attributes). Every DOM-association path is empty, so the whole multi-signal pipeline starves at the first step.

### 1.5 External research (verified sources)
- **AkioCkist/social_downloader_extension** — `src/csui/tiktok/DownloadTiktokMediaOnMainPage.tsx` (lines 19–25): feed download derives the post id from `articleElement.querySelector("div.xgplayer-container.tiktok-web-player")?.getAttribute("id")?.split("-").pop()`. Source: https://github.com/AkioCkist/social_downloader_extension/blob/main/src/csui/tiktok/DownloadTiktokMediaOnMainPage.tsx (verified at commit `b4f339a71d8303407bae2eac5d4ed2a3c71917e6`).
- **iozmioxo/TikTok-No-Watermark-Downloader** — `content.js` `findVideoContainer` (lines 196–210): walks **15** ancestor levels looking for `data-aweme-id`/`dataset.awemeId` or any `a[href*="/video/"], a[href*="/photo/"]` link. Source: https://github.com/iozmioxo/TikTok-No-Watermark-Downloader/blob/main/content.js (verified at commit `ff75a57e143757743240f301a2c12979a3b7702d`).
- **cat0x01/TikTok_Downloader** — `scripts/content.js` `resolveUrl` (lines 103–123): collects `a[href*="/video/"]` inside the card, then walks **14** ancestors for an anchor wrapping the card. Source: https://github.com/cat0x01/TikTok_Downloader/blob/main/scripts/content.js (verified at commit `af3294df9f1473ce8bccaaf96fd6297e776b592d`).
- **yt-dlp** — `yt_dlp/extractor/tiktok.py`: TikTokIE reads `__UNIVERSAL_DATA_FOR_REHYDRATION__` / `SIGI_STATE` (`webapp.video-detail.itemInfo.itemStruct`, `webapp.recommend-list`), formats from `video.bitrateInfo[].PlayAddr.UrlList`, and marks `media-video-hvc1` bytevc1 ladder entries as video-only (`acodec: none`, issue links 16622/17372). Source: https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/tiktok.py (verified at commit `526601c4a3910b18638c9def33cb677dfa901317`, lines 112–119, 579–618).

### 1.6 Verified facts vs assumptions vs blocked
- **Verified (fixture):** empty evidence → `unresolved` with zero candidates on the exact live DOM shape; extractor ladder extraction itself works when given the id (synthetic suite + repro with injected id resolve).
- **Verified (third-party source):** three independent open-source extensions read the feed id from the player container id / `data-aweme-id` / nearby links; yt-dlp reads the same embedded JSON scopes we already parse.
- **Assumption (not live-verified):** live TikTok feed cards consistently carry the `xgplayer-container-<id>` element id. Based on the three independent implementations above and the captured DOM shape; live TikTok requires an account session here (`BLOCKED` externally).
- **Blocked:** live authenticated TikTok verification (login wall in headless runs).
- **Secondary issue (documented, not fixed in this phase):** TikTok `bitrateInfo` adaptive ladder entries can be video-only (yt-dlp marks `media-video-hvc1` as `acodec: none`); our `buildTikTokRecord` currently marks every ladder entry `hasAudio: true`. Left unchanged here because collection fails before variant selection; noted as follow-up.

### 1.7 Proposed fix (minimal, scoped)
Extend only the TikTok DOM adapter in `content.js`:
1. Add `data-aweme-id` to `extractFromAttributes` rules (kind `media`, numeric).
2. Add a `findContainer` for TikTok that prefers `[data-e2e]`/article ancestors (existing selectors already do), and extend `extractFromAttributes`/`extractFromLinks` handling with one adapter-specific evidence source: the player container element id. Implement as an adapter `extractFromAttributes`-adjacent rule matching elements whose `id` matches `^xgplayer-container-(\d{6,})$` (kind `media`, strong). This is a **structural id** (element id), not a fragile class/selector chain — the same signal three open-source extensions rely on.
3. No changes to the resolver, thresholds, extractor JSON parsing, or download pipeline. With a DOM id present, the existing `/api/item/detail/` refresh and `findCandidates` flow complete unchanged.

### 1.8 Risks / safety constraints
- The `xgplayer-container-<id>` id is TikTok's own player mount; a wrong id would resolve the wrong aweme — mitigated because the id is only used as lookup key and the resolver still requires the candidate to match the snapshot (duration/poster/index corroboration) before selection; conflicts still refuse.
- Must not weaken thresholds or add broad interception. No overlay/hit-testing changes.
- If TikTok changes the player element id format, the rule simply stops matching (graceful degradation to current behavior); no fragile class selectors are introduced.

### 1.9 Regression test plan
- Controlled-fixture test: TikTok feed card with `xgplayer-container-<id>` (no links/attrs) → Collect resolves to the matching recommend-list record (correct url/postId), Download payload `identityId` equals the aweme id.
- Negative test: `xgplayer-container-<idA>` card whose embedded JSON only contains item `idB` → no silent selection of `idB` (unresolved/conflict preserved).
- Existing TikTok extractor suites must keep passing (no weakening).

### 1.10 Investigation status
`COMPLETED` (root cause verified in controlled fixture; live auth verification remains external).

---

## 2. Threads

### 2.1 Reported failure
`No reliable video identity found for the selected element.` on live Threads.

### 2.2 Reproduction evidence
Fixture (threads case in `tests/tmp-platform-repro.js`): article with video (`blob:`), container link `/@someuser/post/TH12345`, page at `/@someuser`, and a simulated SPA `/ajax/threads-post/TH12345` fetch returning `{data:{thread:{code:'TH12345', pk:'777777777', video_versions:[...], ...}}}` (Instagram media shape). Run output (unmodified sources):
```json
{"evidence":[{"id":"TH12345","kind":"post","source":"container-link"}],"status":"unresolved","candidates":[]}
```
DOM association works; the pipeline starves at the extractor step: the `/ajax/` response was **not** intercepted, and the refresh fallback fetched a non-existent URL shape.

### 2.3 Actual execution path
1. `primaryId = 'TH12345'` → `handleLookup('threads', 'TH12345')` → `scanEmbeddedScripts()` (feed page has no embedded post JSON — media arrives via XHR) → `findCandidates` → `[]`.
2. `refreshForPlatform('threads', 'TH12345')` → since `location.href` does not contain the code, it fetches `https://www.threads.net/post/TH12345` — **not a real Threads permalink** (real shape `/@<user>/post/<code>`); on the fixture it 404s; on live it would return an HTML shell without the post media (`hasRelevantKeywords` gate fails or no `image_versions2` script). → no fresh data.
3. Meanwhile the page's own `/ajax/...` response carrying `video_versions` was skipped: `shouldInspectUrl('threads')` only matches `/graphql|\/api\/|\.json/i` — `/ajax/` is not matched, so `ingestText` never sees it.
4. Resolver: zero candidates → `UNRESOLVED`.

### 2.4 Root cause (verified)
Two independent gaps, either of which alone starves the pipeline:
- **(a)** `shouldInspectUrl` for Threads misses the `/ajax/` endpoints where Threads actually delivers post media JSON.
- **(b)** `refreshForPlatform('threads')` builds a permalink without the username segment (`/post/<code>` instead of `/@<user>/post/<code>`), so the fallback page fetch cannot recover the media.

### 2.5 External research (verified sources)
- **wenayy/Pluck** — `src/content/sites/threads.js` (lines 12, 43–61): `POST_RE = /\/@[\w.]+\/post\/([A-Za-z0-9_-]{5,})/`; fallback fetches `` `/@${user}/post/${ctx.id}` `` with the author resolved from a nearby `a[href^="/@"]` (`authorNear`, 14 ancestor levels); "Threads has no public JSON endpoint we can rely on; re-read the post page." Source: https://github.com/wenayy/Pluck/blob/main/src/content/sites/threads.js (verified at commit `34adcad4832b582b67c5339d9687d96bf2ea4cb4`).
- **wenayy/Pluck** — `src/page/hook.js` (lines 39–41): URL filter for Instagram/Threads explicitly includes `` u.pathname.startsWith('/ajax/') `` alongside `/api/`/`/graphql/`. Source: https://github.com/wenayy/Pluck/blob/main/src/page/hook.js.
- **AkioCkist/social_downloader_extension** — `src/csui/threads/DownloadThreadsPost.tsx` (lines 16–42): resolves the post URL from the post wrapper's `<time>` → `time.closest('a').href` (i.e. the `/@user/post/CODE` permalink anchor), then resolves by shortcode server-side. Source: https://github.com/AkioCkist/social_downloader_extension/blob/main/src/csui/threads/DownloadThreadsPost.tsx (verified at commit `b4f339a71d83`).
- **yt-dlp** — `yt_dlp/extractor/instagram.py` covers the Threads media shape via the Instagram extractor family (Threads uses Instagram "v1" media objects: `video_versions`, `image_versions2`, `carousel_media`). Source: https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/instagram.py (verified at commit `526601c4a391`).

### 2.6 Verified facts vs assumptions vs blocked
- **Verified (fixture):** DOM post-code association works; `/ajax/` JSON with `video_versions` is indexable by the existing Meta parser when ingested; refresh URL shape `/post/<code>` yields nothing.
- **Verified (third-party source):** Pluck intercepts `/ajax/` on Threads and builds `/@<user>/post/<code>` fallback URLs; AkioCkist reads the permalink anchor from the post wrapper.
- **Assumption:** live Threads media JSON arrives on `/ajax/...` paths (per Pluck's filter) and the post wrapper contains a `/@user/post/CODE` anchor (per both extensions). Live Threads requires an account session here → `BLOCKED` externally.
- **Blocked:** live authenticated Threads verification.

### 2.7 Proposed fix (minimal, scoped)
1. `page-extractor.js` `shouldInspectUrl`: add `/ajax/` to the threads branch (keep instagram/facebook unchanged or aligned with their own paths — Pluck uses the same filter for all three; we scope to threads to avoid broadening interception elsewhere).
2. `page-extractor.js` `refreshForPlatform('threads')`: build the fallback permalink as `/@<user>/post/<code>` when a username is available, else keep current behavior. The username comes from the DOM evidence the content script already collects — extend the Threads adapter in `content.js` to also capture the author from the post permalink (`/@<user>/post/<code>`) and pass it through the existing lookup payload (no new message channels).
3. No resolver/threshold/overlay changes.

### 2.8 Risks / safety constraints
- Interception remains read-only and keyword-gated (`hasRelevantKeywords` requires `video_versions`/`carousel_media`/etc. before parsing); adding `/ajax/` to the URL allowlist for threads only does not broaden any other site's interception.
- Wrong-author fallback URL: if the author captured from the container link does not match the post owner, the fetch returns a shell and we degrade to current behavior (no wrong-media risk — the resolver still requires identity match).
- Must not affect Instagram/Facebook paths.

### 2.9 Regression test plan
- Fixture test: threads page where media JSON arrives **only** via `/ajax/` fetch → Collect resolves to the correct `video_versions` record.
- Fixture test: no `/ajax/` traffic, refresh fallback to `/@someuser/post/TH12345` HTML with embedded post JSON → resolves.
- Negative: `/ajax/` response for a different post code must not associate with the selected video (evidence id mismatch → no silent selection).
- Existing Threads extractor suites keep passing.

### 2.10 Investigation status
`COMPLETED` (root cause verified in controlled fixture; live auth verification remains external).

---

## 3. LinkedIn

### 3.1 Reported failure
`No reliable video identity found for the selected element.` on live LinkedIn.

### 3.2 Reproduction evidence
Two fixture cases (linkedin / linkedin-progressive in `tests/tmp-platform-repro.js`) model the real 2025/2026 feed:
- (a) `<video data-sources='[{"src":"https://dms.licdn.com/playlist/vid/v2/D5605AQH1a2b3c/mp4-720p-30fp-crf28/...","type":"video/mp4"}]'>` (MP4 only) inside `[data-urn="urn:li:activity:555555555"]`.
- (b) `VideoPlayMetadata` object with `progressiveStreams: [{width, height, bitRate, mediaType: 'video/mp4', streamingLocations: [{url: 'https://dms.licdn.com/...mp4-720p...'}]}]`, `entityUrn: 'urn:li:digitalmediaAsset:D5605AQH1a2b3c'`, `adaptiveStreams: []`.

Run outputs (unmodified sources): both cases →
```json
{"evidence":[{"id":"555555555","kind":"post","source":"container-attr"}],"status":"unresolved","candidates":[]}
```
DOM association (activity id from `data-urn`) works; the extractor finds no media record.

### 3.3 Actual execution path
1. `primaryId = '555555555'` → `handleLookup('linkedin', ...)` → `scanEmbeddedScripts()` + `scanLinkedInDom()`.
2. Case (b): `extractFromObject` → `linkedinUrnIds` sets context ids; `hasVideoKeys` is true (`obj.progressiveStreams`) → `buildLinkedInRecordFromObject(obj, ctx)` → `extractM3u8Strings` finds **no `.m3u8`** (payload is progressive-MP4 only) → returns `null`. Also `ctx.linkedinId` is `null` here because `entityUrn` is `urn:li:digitalmediaAsset:...` (asset URN, not activity URN) and there is no activity URN in scope.
3. Case (a): `scanLinkedInDom` finds the container and the video's `data-sources`, but `extractUrlsFromAttrs` only extracts `.m3u8` URLs → `urls: []` → no record.
4. `findCandidates('linkedin','555555555')` → `[]` → `refreshForPlatform('linkedin')` re-runs the same scans → still `[]` → `UNRESOLVED`.

### 3.4 Root cause (verified)
The LinkedIn extractor is m3u8-only in both ingestion paths while real LinkedIn feeds deliver progressive MP4:
- `VideoPlayMetadata.progressiveStreams[].streamingLocations[].url` (dms.licdn.com MP4 playlist URLs),
- DOM `data-sources` JSON attribute whose `src` entries are MP4 (`type: "video/mp4"`).
Additionally, `VideoPlayMetadata.entityUrn` is a `digitalmediaAsset` URN, not the activity URN, so even when a record is built its key must be associable to the post via the shared asset id that also appears inside the stream/poster URLs.

### 3.5 External research (verified sources)
- **yt-dlp** — `yt_dlp/extractor/linkedin.py`: `LinkedInIE` (lines 88–98) parses the `<video data-sources>` JSON attribute directly (`_parse_json(video_attrs['data-sources'])`) for formats; `LinkedInLearningIE`/event extractor (lines 310–334) extracts `VideoPlayMetadata` with `progressiveStreams[].streamingLocations[].url` plus HLS `adaptiveStreams` only when protocol is HLS. Source: https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/linkedin.py (verified at commit `526601c4a391`).
- **wenayy/Pluck** — `src/shared/parsers/linkedin.js` (lines 19–35, 76–89): `assetIdFromUrl` extracts the asset id from `/(?:vid|image|document)\/(?:v\d+\/)?([A-Za-z0-9_-]{10,})\//`; `streamsFrom(meta)` reads `progressiveStreams[].streamingLocations[0].url`; `parseDataSources` parses the `data-sources` attribute for `https:` MP4 srcs (height from `mp4-(\d{3,4})p`). Post is keyed by **asset id**, aliased with `o.media`/`o.entityUrn`. Source: https://github.com/wenayy/Pluck/blob/main/src/shared/parsers/linkedin.js (verified at commit `34adcad4832b`).
- **wenayy/Pluck** — `src/content/sites/linkedin.js` (lines 41–66, 88–94): matches a `<video>` to its data through the **shared asset id** found in poster/stream URLs (`fromStore`), reads `data-sources` via `parseDataSources`, and notes the 2026 feed plays a blob while MP4 addresses live in page state (`src/page/hook.js` React-fiber probe — a main-world probe we deliberately do not adopt in this phase). Source: https://github.com/wenayy/Pluck/blob/main/src/content/sites/linkedin.js.
- **yurist38/linkedin-video-downloader** — `src/content/Page.ts` (lines 79–84): simplest approach — attaches a button reading `videoEl.src` directly. Not applicable to blob players; cited for completeness. Source: https://github.com/yurist38/linkedin-video-downloader/blob/master/src/content/Page.ts (verified at commit `9d2e6744d342`).

### 3.6 Verified facts vs assumptions vs blocked
- **Verified (fixture):** both MP4-only ingestion paths produce zero records with unmodified sources; the m3u8 paths still work (existing extractor suite passes).
- **Verified (third-party source):** yt-dlp and Pluck both parse `progressiveStreams` and DOM `data-sources` MP4 as the primary LinkedIn sources; asset id `D…` appears identically in stream and poster URLs and can associate a video element with its metadata.
- **Assumption:** the activity id from `data-urn` (or link) plus the asset id association is sufficient on the live feed; new-feed `role="listitem"` containers without `data-urn` are not covered by the DOM adapter's link patterns in all cases (Pluck supports `[role="listitem"]`). We keep scope to the two verified ingestion gaps; the React-fiber page-state probe (Pluck `src/page/hook.js`) is **not** adopted — it would add a new main-world probe surface; documented as a possible future fallback if blob-only feeds appear.
- **Blocked:** live authenticated LinkedIn verification (feed redirects to login here).

### 3.7 Proposed fix (minimal, scoped)
In `page-extractor.js` only:
1. `buildLinkedInRecordFromObject`: also extract progressive MP4 formats from `progressiveStreams[]` (`width`/`height`/`bitRate`/`mediaType` mp4 filter + `streamingLocations[].url`), alongside existing m3u8 extraction. Key the record under both the activity id (when present in context) and the asset id parsed from the stream/poster URL (`/(?:vid|image)\/(?:v\d+\/)?([A-Za-z0-9_-]{10,})\//`, same formula as Pluck/yt-dlp URL shapes). Records with only m3u8 keep today's behavior.
2. `scanLinkedInDom` / `extractUrlsFromAttrs`: parse `data-sources` (and the existing attr list) as JSON when it does not contain `.m3u8`, collecting `https:` `src` entries as progressive MP4 variants (height from the `mp4-(\d{3,4})p` path segment when present).
3. Association: put the record under the activity id **and** asset-id keys so `findCandidates` hits it from the DOM `data-urn` id; the resolver's existing identity matching (`contextIds` include `assetId`) associates the rest. No resolver changes.
4. `platformKeywords('linkedin')` already includes `progressiveStreams` — no change needed there.

### 3.8 Risks / safety constraints
- Must keep m3u8 behavior identical (existing tests `LinkedIn DOM data-sources yields HLS stream` / `extracted adaptiveStreams resolves HLS`).
- Multiple videos on one feed: records are keyed per asset id, so adjacent posts cannot collide; the resolver's poster/duration corroboration and conflict rules remain fully in force.
- No new network requests, no page-world probes, no download-path changes.

### 3.9 Regression test plan
- Fixture: `data-sources` MP4-only video in a `data-urn` container → Collect resolves to the MP4 record keyed by the activity id (streamType `progressive`, `hasAudio: true`).
- Fixture: `VideoPlayMetadata` with `progressiveStreams` only → resolves; record also findable by asset id.
- Both existing HLS cases keep passing unchanged.
- Negative: `data-sources` referencing a different activity's asset must not silently associate (activity-id key mismatch → no selection).

### 3.10 Investigation status
`COMPLETED` (root cause verified in controlled fixture; live auth verification remains external).

---

## 4. X / Twitter

### 4.1 Reported failure
`Conflicting video identity evidence — refusing to collect the wrong video.` on live X.

### 4.2 Reproduction evidence
Fixture (x case in `tests/tmp-platform-repro.js`): outer tweet `article[data-testid="tweet"]` containing (1) its own timestamp link `/alice/status/1111111111111111111/`, (2) the video with a full-surface link `/alice/status/1111111111111111111/video/1`, and (3) a **quoted tweet** rendered as a nested `article[data-testid="tweet"]` with its own timestamp link `/bob/status/2222222222222222222/`. Embedded GraphQL JSON contains the outer tweet's media. Run output (unmodified sources):
```json
{"evidence":[{"id":"1111111111111111111","source":"container-link"},{"id":"2222222222222222222","source":"container-link"}],
 "status":"conflict","reason":"Conflicting video identity evidence — refusing to collect the wrong video.",
 "contradictions":[{"type":"conflicting_dom_identity_evidence","severity":"hard","detail":"selected element container yielded conflicting strong identities (1111111111111111111,2222222222222222222)"}]}
```
This reproduces the exact user-reported error and message.

### 4.3 Actual execution path
1. `snapshotVideo` → container = outer `article` (via X adapter selectors) → `extractIdentityEvidence` walks container + ancestors → `domLinkEvidence(container, [/\/status\/(\d+)/])` collects **all** `/status/` links in the article — including the quoted tweet's permalink inside the nested `<article>`.
2. Two strong post ids → resolver `resolve()`: global rule `conflicting_dom_identity_evidence` (two distinct strong post ids) → `STATUS.CONFLICT` regardless of candidates.
3. The resolver is behaving exactly as designed (it cannot know which tweet the video belongs to when evidence conflicts); the defect is evidence over-collection in the X adapter.

### 4.4 Root cause (verified)
`domLinkEvidence` for X has no concept of tweet-article ownership. A quoted tweet's status link belongs to the nested `<article>`, not to the outer tweet the video lives in. Both open-source references solve this explicitly.

### 4.5 External research (verified sources)
- **wenayy/Pluck** — `src/content/sites/x.js` `tweetIdOf(article)` (lines 13–25): "The tweet id of an `<article>`. X no longer ships `<time>` or data-testid in the timeline, so we read the article's own status links (**links that sit inside a nested, quoted `<article>` belong to the quoted tweet instead**)": `for (const a of article.querySelectorAll('a[href*="/status/"]')) { if (a.closest('article') !== article) continue; ... }`. Also prefers the media-wrapping link `/user/status/ID/(photo|video)/N` (exact tweet + index) via `el.closest('a[href*="/status/"]')`. Source: https://github.com/wenayy/Pluck/blob/main/src/content/sites/x.js (verified at commit `34adcad4832b`).
- **wangsen2020/x-media-downloader** — `src/injected.js` scan (lines 96–187): walks GraphQL JSON with a per-node `tweetId` context so quoted/reposted media is filed under the **current** tweet id, explicitly noting that keying on `source_status_id_str` "made the button miss and fall through to the public API"; `src/content.js` `statusInfoFromArticle` (lines 284–297) prefers the status link that contains a `<time>` element. Sources: https://github.com/wangsen2020/x-media-downloader/blob/main/src/injected.js and .../src/content.js (verified at commit `0b4af4424755`).
- **Teylersf/x-video-downloader** — `content.js` `getTweetInfo` (lines 88–118): takes the tweet id from the timestamp link: `article.querySelector("time")?.closest("a")` then `/status/(\d+)/`. Source: https://github.com/Teylersf/x-video-downloader/blob/master/content.js (verified at commit `c3d20bdfd977`).
- **yt-dlp** — `yt_dlp/extractor/twitter.py` (lines 1336–1343): `videos = traverse_obj(status, ((None, 'quoted_status'), 'extended_entities', 'media', ...))` — quoted media is deliberately nested under `quoted_status`, i.e. a separate identity scope. Source: https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/twitter.py (verified at commit `526601c4a391`).

### 4.6 Verified facts vs assumptions vs blocked
- **Verified (fixture):** two strong post ids → global conflict; with the quoted link excluded (Phase 3 fix), the same fixture resolves to the outer tweet's record with high confidence (see §Implementation status).
- **Verified (third-party source):** Pluck explicitly skips links whose `closest('article')` differs; Teylersf/wangsen prefer the timestamp link; yt-dlp scopes quoted media separately.
- **Assumption:** live X still renders quoted tweets as nested `<article>` elements (per Pluck's comment written against the current timeline). Live X requires an account session here → `BLOCKED` externally.
- **Blocked:** live authenticated X verification.

### 4.7 Proposed fix (minimal, scoped)
In `content.js`, X adapter only:
1. `extractFromLinks(container, video)`: filter candidate status links to those that **belong to the same tweet article** — a link is excluded when its `closest('article, [data-testid="tweet"]')` is a tweet container different from (and not containing) the video's own tweet container. Implementation mirrors Pluck's rule using the adapter's own container semantics (compare against the container that `findContainer` selected, plus `closest('article')` ownership), keeping the existing video-association filters (`isLinkStronglyAssociatedWithVideo`, local media shell) untouched.
2. Prefer (do not require) the media-wrapping link `/status/<id>/(video|photo)/N` and the timestamp link when both the outer and quoted ids survive edge layouts; the ownership filter alone resolves the reproduced conflict.
3. No resolver/threshold changes: if a page genuinely yields two strong ids for one video (e.g. an undecorated retweet shell), conflict refusal stays exactly as today.

### 4.8 Risks / safety constraints
- The ownership filter must never *hide* a genuine conflict: it only removes links that are provably inside a different tweet's article element. If X renders quoted tweets without a nested article, the filter degrades to current behavior (no change).
- Multi-media tweets: media index association (`/video/N`, `/photo/N` wrapping links) must still produce per-media candidates; the existing `mediaIndex` pipeline is untouched.
- No changes to GraphQL parsing (`extractXObject` already files media under the current tweet id, like wangsen's fixed behavior).

### 4.9 Regression test plan
- Fixture: quoted tweet inside outer article → resolves to outer tweet's media; quoted id never appears in evidence.
- Fixture: video inside the quoted tweet itself → resolves to the quoted tweet's id (ownership filter picks the inner article).
- Genuine-conflict preservation: an article with two same-level `/status/` links not separable by ownership (both inside the same article, e.g. a manually crafted retweet shell) still refuses.
- Existing X extractor suites (HLS master, multi-media, pinned identity) keep passing.

### 4.10 Investigation status
`COMPLETED` (root cause verified in controlled fixture; live auth verification remains external).

---

## 5. Pinterest — overlay obstruction

### 5.1 Reported failure
Manual testing reports an overlay/layer obstructing the toolbar buttons, making hover and interaction difficult/impossible.

### 5.2 Reproduction evidence (live public pages, real extension)
Live CDP diagnostics on real `www.pinterest.com` pages with the actual unpacked extension (`tests/tmp-pin-live-diag*.js`, local only):

- Both the search page (`/search/pins/?q=video`) and closeup page (`/pin/664281013778109217/`) render videos (`blob:` src) and the extension overlay host mounts correctly inside the video's local parent (`player_1r`), toolbar placed top-right with real button rectangles.
- At the button coordinates, `document.elementsFromPoint()` returns as top elements:
  1. `div[aria-label="modal"][role="dialog"][aria-modal="true"]` — `position: fixed; inset: 0; overflow-y: scroll` full-viewport, transparent background, containing a **login/signup form** ("Welcome to Pinterest / Log in to discover more ideas…").
  2. Its parent scrim `div.bottom0_K.box_k.fixed_K...` — `position: fixed; z-index: 10001; background-color: rgba(0,0,0,0.6)`, full viewport.
  3. Then `MC-VIDEO-OVERLAY` (our host, `z-index: 3`, pointer-events none outside buttons), then the `VIDEO`.
- Isolated-world probe at the collect button point: `hit: null`, `isFixedOrStickyPageChrome(top): true`, `topContainsVideo: false` — i.e. `resolveOverlayActionAtPoint` refused the hit because the top element is fixed page chrome that does not contain the video.
- **Control experiment:** with the modal/scrim `pointer-events` disabled via CDP (simulating its absence), the identical page+extension produced: `hit: "collect"`, `protected: false`, hover class `is-hover` applied and the button visually highlighted. Overlay mounting, geometry placement, hit-testing, and click handling are all fully functional on Pinterest; **only the login modal blocks them**.

### 5.3 Actual execution path
1. Overlay host mounts in the video's local parent with local `z-index: 3` (by design — no z-index escalation, no body-level portal).
2. Hover/click at the button point → `resolveOverlayActionAtPoint` → `elementsFromPoint` top element is the fixed login modal (outside the video subtree) → `isFixedOrStickyPageChrome` → true → `isLocalMediaOccluder` → false → hit rejected → no hover highlight, no click.
3. This is the documented "covered by page headers/modals according to the site's stacking context" design (README, overlay section): fixed page chrome outside the media subtree wins.

### 5.4 Root cause (verified)
On logged-out sessions Pinterest paints a genuine full-viewport login modal (`aria-modal`, fixed, `z-index: 10001` scrim) above everything, including the video area. The extension's conservative hit-testing correctly yields to it — so on logged-out pages the toolbar is unusable by design. The reported manual obstruction is fully explained by this modal if the manual session was logged out. Logged-in Pinterest (no modal) could not be verified here.

### 5.5 External research (verified sources)
- **qiao-hehe/pinterest-hd-downloader** — `src/content.js` (lines 151–224, 551–560): uses `closest('[data-test-id="pin"], [data-test-id="pinWrapper"], [data-test-id="closeup-image"], [data-test-id="visual-content-container"], [data-test-id="story-pin-image-block"], a[href*="/pin/"]')` scoping and a `performance.getEntriesByType('resource')` fallback for `pinimg.com/videos/*.mp4`; on the closeup page it falls back to the most recent loaded Pinterest MP4 resource when the `<video>` itself is a blob. Source: https://github.com/qiao-hehe/pinterest-hd-downloader/blob/main/src/content.js (verified at commit `4866618d2a14`).
- **danieldev10/pinit** — `extension/content.js` (lines 1–135): watches `performance.getEntriesByType('resource')` for `pinimg.com/...(.m3u8|.mp4)` URLs and surfaces a download button from the background state; `src/pinterest.js` resolves pin pages server-side by parsing the pin HTML for media candidates. Sources: https://github.com/danieldev10/pinit/blob/main/extension/content.js, .../src/pinterest.js (verified at commit `8b3d266a076a`).
- **yt-dlp** — `yt_dlp/extractor/pinterest.py` (lines 60–108, 112–115): pin media lives in embedded JSON `videos.video_list` / `story_pin_data.pages[].blocks[].video.video_list` (verified against pin `664281013778109217` in their test suite — the same pin used in our live diagnostics). Source: https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/pinterest.py (verified at commit `526601c4a391`).
- None of the surveyed extensions attempt to punch through a page modal; they either float a fixed button (pinit, documentElement-level) or scope to card containers (qiao-hehe). Their fixed-documentRoot buttons would *also* sit under Pinterest's `z-index: 10001` scrim.

### 5.6 Verified facts vs assumptions vs blocked
- **Verified (live):** obstruction is exactly the logged-out login modal + scrim; overlay geometry/hit-testing/click all work when the modal is absent; overlay host mounts in the correct local parent on both search and closeup pages.
- **Verified (live, identity):** closeup page DOM yields strong pin id evidence (`/pin/<id>/repin/` container link + page URL); search-page masonry cards carry **no** `/pin/` links or pin-id attributes in the DOM (only `gated-pin-rep`/`gated-pin-video`/`data-grid-item` structures), so feed-card identity has no DOM anchor.
- **Assumption:** the owner's manual obstruction report occurred on a logged-out session (the modal explains it completely); logged-in pages may expose different layers.
- **Blocked:** logged-in Pinterest verification (no account).

### 5.7 Decision for this phase
- **No hit-testing change.** Allowing clicks/hover through a genuine `aria-modal` full-viewport dialog would violate the project's stated safety design ("page headers/modals win outside the media subtree") and the phase constraints (no new broad interception). The modal is a real user-facing wall; silently collecting through it risks acting on a page state the user cannot even see or interact with.
- The correct remediation for logged-out obstruction is user-side (sign in), and for logged-in sessions we have no reproduced obstruction. Documented as **root cause identified; no code change** for this sub-issue.
- Identity (§6) is addressed separately below.

### 5.8 Regression considerations
Any future change here must keep: fixed/sticky chrome refusal, protected native controls, no z-index escalation, no body-level portals. Current behavior already covered by `tests/extension-e2e-tests.js` fixed-header occlusion cases.

### 5.9 Status
`COMPLETED` for the logged-out root cause (live-verified with a control experiment); logged-in verification `BLOCKED` (external).

---

## 6. Pinterest — identity resolution (secondary)

### 6.1 Observed behavior (live)
- Closeup pin page (`/pin/664281013778109217/`): extension snapshot shows strong container-link evidence (`/pin/664281013778109217/repin/`, distance 3) plus moderate page-url evidence; the synthetic extractor suite already resolves `__PWS_DATA__` pins with progressive-MP4 preference. The pipeline is expected to resolve on closeup pages with embedded PWS data (fixture-verified end-to-end in the repro harness).
- Search/masonry feed cards: zero identity evidence (no pin links/attrs in DOM). `refreshForPlatform('pinterest')` without an id cannot fetch the pin page. Poster-URL association is the only plausible anchor: the `<video>` poster (`i.pinimg.com/videos/thumbnails/originals/...jpg`) is derivable from the pin's own data in some payloads (yt-dlp's pin fixtures show thumbnail fields), but not reliably across all payload shapes.

### 6.2 External research
See §5.5 — qiao-hehe scopes to `data-test-id` card containers and falls back to `performance.getEntriesByType('resource')` pinimg MP4 URLs on closeup pages; pinit watches resource entries globally; yt-dlp extracts from embedded `__PWS_DATA__`/redux pin JSON (`videos.video_list`), matching our existing `buildPinterestRecord`.

### 6.3 Verified facts vs assumptions
- **Verified (fixture):** `__PWS_DATA__` pin with `videos.video_list` resolves with progressive preference (existing extractor suite).
- **Verified (live):** closeup DOM exposes strong pin id evidence; masonry cards expose none.
- **Assumption:** live closeup pages embed usable PWS/redux pin JSON for logged-out sessions (yt-dlp's test for the same pin passes with `extract_formats` from embedded data). Not re-verified against the live HTML in this session (page fetch shell only).

### 6.4 Decision for this phase
- Keep Pinterest identity handling unchanged: closeup pages have a working path (DOM evidence + embedded JSON + `/pin/<id>/` refresh already implemented in `refreshForPlatform`); masonry feed-card association would require a poster/resource-timing correlation layer which is a **new** association mechanism — out of the minimal-fix scope and risky (wrong-pin association). Documented as a limitation with the poster-matching direction noted.
- No regression risk added; existing Pinterest extractor tests keep passing.

### 6.5 Status
`COMPLETED` (closeup path verified; feed-card limitation documented); live logged-in verification `BLOCKED`.

---

## 7. Cross-platform constraints honored by this investigation

1. No reset/revert/overwrite of the Phase 1 stabilization work; working tree at `7a350b2` plus gitignored local test scripts only.
2. Resolver confidence thresholds (`SCORE_HIGH 50`, `SCORE_MEDIUM 20`, `MARGIN_CONFLICT 15`), conflict rules (`conflicting_dom_identity_evidence`, competing candidates, pinned mismatch), and selection snapshots untouched in all proposed fixes.
3. No z-index escalation, no body-level overlay portals, no new broad network interception (threads `/ajax/` addition is platform-scoped and keyword-gated), no duplicate download paths; download service/lifecycle untouched.
4. No fragile selectors: TikTok fix keys on a structural element id pattern (`xgplayer-container-<digits>`) and `data-aweme-id` attributes — the same signals used by three independent open-source extensions; X fix uses DOM ownership semantics (`closest('article')`), not class names.
5. Instagram/Facebook behavior untouched (verified by full regression suite in Phase 5).
6. All temporary diagnostics (`tests/tmp-*`) are local-only (gitignored `tests/*`) and removed before the final commit.

---

## 8. Implementation status (Phase 3–5)

### Changes made (minimal, scoped)

- `content.js`
  - **TikTok:** added `data-aweme-id` attribute evidence and structural `xgplayer-container-<digits>` element-id evidence (with bounded ancestor/descendant scan inside the selected container). No selector/class escalation; no resolver changes.
  - **X:** added same-tweet ownership filtering to X link evidence (`filterLink` in `domLinkEvidence` + adapter filter) so status links inside a nested quoted-tweet `<article>` are not attributed to the outer tweet's selected video. Genuine same-article conflicts remain conflicts.
- `page-extractor.js`
  - **Threads:** added `/ajax/` to Threads `shouldInspectUrl` (platform-scoped, still keyword-gated by existing ingestion guards). Fixed refresh fallback to prefer the real `/@<user>/post/<code>` permalink discovered from DOM anchors before the legacy `/post/<code>` fallback.
  - **LinkedIn:** extended `buildLinkedInRecordFromObject` to extract progressive MP4 variants from `progressiveStreams[].streamingLocations[]` (and direct progressive URL fields) when HLS is absent, and to index by both activity id and digital-media asset id from stream URLs. Extended `scanLinkedInDom()` `data-sources` parsing to accept JSON MP4 `src` entries (not m3u8-only). Existing HLS behavior preserved.
- No resolver threshold/conflict-rule changes. No download-path changes. No z-index/overlay hit-testing changes. No Instagram/Facebook logic changes.

### Regression tests added/updated

- `tests/extractor-test.js` (local, existing harness; extended):
  - LinkedIn DOM `data-sources` progressive MP4 resolves (new).
  - LinkedIn `VideoPlayMetadata.progressiveStreams` resolves by activity id and by asset id (new).
  - Threads `/ajax/` JSON fetch ingestion resolves (new, proves platform-scoped interception + existing parser).
  - Existing Instagram/Facebook/Threads/TikTok/X/Pinterest/LinkedIn/Reddit/integration assertions kept and passing.

### Automated verification (real Edge)

- `node tests/extractor-test.js` (Edge 159.0.4402.78) — **PASS** (`All platform extractor suites passed`, includes new LinkedIn/Threads regressions and existing IG/FB/Threads/TikTok/X/Pinterest/Reddit/integration cases).
- Node unit/contract suites — **PASS**:
  - `tests/download-lifecycle.test.js` (18 passed)
  - `tests/download-runtime.test.js` (22 passed, 0 failed)
  - `tests/download-service.test.js` (6 passed)
  - `tests/download-state.test.js` (16 passed)
  - `tests/gallery-contract.test.js` (9 passed)
  - `tests/overlay-geometry.test.js` (18 passed)
  - `tests/manifest-injection.test.js` (4 passed)
  - `tests/facebook-reels-resolver.test.js` (5 passed)
- Controlled real-browser repro harness (`tests/tmp-platform-repro.js`, local only, removed before commit) against unmodified-then-fixed sources in Edge confirmed:
  - X: previously `conflict` (`conflicting_dom_identity_evidence`, outer+quoted ids) → now **resolved** to outer tweet (`111...`, `m111`) with quoted id excluded.
  - LinkedIn: previously `unresolved` (0 candidates) → now **resolved** for DOM `data-sources` MP4 and `progressiveStreams` object cases.
  - TikTok: previously `unresolved` (no DOM evidence) → now **resolved** via `xgplayer-container-<awemeId>` evidence to the matching recommend-list record.
  - Threads: previously `unresolved` (DOM id found, 0 candidates) → now **resolved** after `/ajax/` ingestion to the correct post code/media.
  - Pinterest: synthetic PWS closeup case still **resolved** (no regression).

### Live/manual verification

- **BLOCKED** (external): live authenticated/manual verification on TikTok, Threads, LinkedIn, X, and logged-in Pinterest. No valid sessions available in this environment; public Threads/TikTok/LinkedIn surfaces showed login/empty shells, and public Pinterest showed a login modal gate.
- **BLOCKED** (tooling): real Google Chrome not installed; all real-browser automation/verification used Microsoft Edge 159.0.4402.78.
- Pinterest logged-out overlay obstruction was live-diagnosed in Edge and is root-caused (full-viewport auth modal/scrim above overlay; `fixedChrome:true`; overlay works when modal absent). No hit-testing behavior change was made.

### Final per-platform status

| Platform | Final status | Notes |
|---|---|---|
| TikTok | `PARTIAL` | Root cause fixed and controlled Edge repro passes (xgplayer-container id evidence + existing extractor). No live authenticated TikTok verification. |
| Threads | `PARTIAL` | Root cause fixed and controlled Edge repro passes (`/ajax/` ingestion + username-aware permalink refresh + existing parser). No live authenticated Threads verification. |
| LinkedIn | `PARTIAL` | Root cause fixed and controlled Edge repro passes (progressive MP4 from `data-sources`/`progressiveStreams` + existing HLS preserved). No live authenticated LinkedIn verification. |
| X / Twitter | `PARTIAL` | Quoted-tweet false-conflict root cause fixed and controlled Edge repro passes; resolver still refuses genuine conflicts. No live authenticated X verification. |
| Pinterest (overlay obstruction) | `BLOCKED` | Logged-out root cause confirmed live (auth modal/scrim). No safe code change (would violate page-chrome-wins/no-z-index-escalation constraint). Logged-in behavior unverified. |
| Pinterest (identity/closeup) | `PARTIAL` | Existing closeup/PWS path preserved and controlled repro passes; live logged-in/feed-card association not verified. |
