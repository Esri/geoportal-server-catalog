# Private imagery in Geoportal: solution and operations

Rollout notes below are historical. Deployment URLs and infrastructure
identifiers are illustrative; use the [installation guide](../INSTALLATION.md)
for current setup.

## Dynamic dataset/layer crawler rollout (deployed 2026-11-11)

Release `stac-ingestion-studio-0.1.0-2026-11-11T15-47-10-858Z-2914e721`
and worker `crawler-20261111` are deployed to pilot Studio. A synthetic extraction
produced one feature-layer item and two oriented-image row items; the full suite
passed (274 passed, 6 skipped), and live Studio assets returned successfully.
The temporary private staging container was deleted and verified absent. No
Geoportal records or containers changed. The separate host Tailscale preview was
not updated.

## Geoportal map layers versus record geometry (deployed 2026-11-10)

Release `review-map-20261110` updates both the local development and Azure staging
Studio and extractor images. Azure uses the existing Linux Docker/Run Command
route with a 288 KB source patch; its built frontend fingerprint must match the
validated development build. No Blob staging, SAS, role changes or catalog writes
were needed. Allow up to ten minutes for initial SDK asset activation rather than
interrupting it at the former one-minute readiness deadline. If activation was
interrupted, stop the sole container using the asset volume before reconciling its
stale activation lock; never remove a live writer's lock.

Geoportal's search result Add button inspects `links_s`. Its client treats every
URL it does not recognize as a service, `.tif`, KML, CSV or ZIP as GeoParquet,
because an async signature probe is evaluated as truthy. Publishing drone JPEG
URLs in `links_s` therefore produced "Add failed … Invalid Parquet file. Corrupt
footer". Geoportal is not modified; Studio now advertises a map layer only when
Geoportal can open it:

| Source metadata | Record geometry shown in results | Add-to-map link (`links_s`) |
| --- | --- | --- |
| GeoTIFF with CRS and GDAL-confirmed COG layout (`LAYOUT=COG`) | Densified extent polygon | Visual (else data) COG URL ending `.tif`/`.tiff`, no query string |
| GeoTIFF/JP2/IMG without confirmed COG layout | Extent polygon | None, with an extractor warning |
| Photo or oriented-imagery frame with GPS | Camera point (not a footprint) | None |
| Point cloud with CRS | Horizontal extent polygon | None |
| Imagery without spatial metadata | Missing until reviewed | None |

Original assets, ISO resources and STAC JSON are unchanged; only the
Geoportal Add hint is withheld. Camera points are never expanded into
footprints. Records published before this change keep their old `links_s`
until they are explicitly republished or updated.

Validation: `tests/geoportal.test.mjs` (62 pass) covers JPEG, point, LAZ,
unconfirmed COG, missing CRS, query-string and visual-preference cases;
the native worker test writes plain GTiff and GDAL COG files and checks only
the COG receives `profile=cloud-optimized`.

### Shared spatial capability contract

`server/spatial-capabilities.mjs` exports the dependency-free
`spatialCapabilities(item, context?)` function for both browser and server consumers.
It accepts a built STAC Item or an incomplete review item and returns:

```js
{
  geometryMeaning: "camera-location" | "coverage/extent" | "unknown",
  imageryDisplay: { eligible: boolean, reasons: string[], links: string[] }
}
```

Optional context is `{ geometrySource?: "imported" | "extracted" | "manual",
category?: "imagery" | "photo" | "video" | "lidar" }`. Supply provenance for the
geometry actually selected, not merely the Draft's source: imported geometry
remains `unknown`; extracted imagery/lidar polygons and validated manual bbox
polygons are `coverage/extent`. Without context, polygons remain `unknown`.
`coverage/extent` does not mean a pixel-valid footprint. A Point is labeled
`camera-location` only when its STAC properties contain `oi:*` or
`studio:camera_*` metadata, or extracted photo/video context is supplied;
a filename never establishes that meaning. Other
Points remain `unknown`. A camera Point is never advertised as an imagery
layer. On the server, the backward-compatible `mapLayerLinks(item)` export
returns exactly `spatialCapabilities(item).imageryDisplay.links`; Geoportal
publication therefore retains the existing `links_s` selection policy.

The shared function only marks a layer eligible for Polygon/MultiPolygon items
with a `data`/`visual` asset whose media type confirms a cloud-optimized
GeoTIFF, whose item or asset has projected CRS metadata, and whose HTTP(S) URL
ends in `.tif`/`.tiff` without a query or fragment. A `visual` asset remains
preferred to `data`. Ineligible items have no links and report reason codes,
including `camera-location-is-not-an-imagery-layer`,
`cloud-optimized-geotiff-required`, `projected-crs-required`, and
`stable-tif-url-required`. The function describes metadata capabilities only;
it does not verify the remote asset bytes or claim oriented-imagery rendering.

Example for an Item produced by `buildItem`:

```js
import { spatialCapabilities } from "./server/spatial-capabilities.mjs";

const { geometryMeaning, imageryDisplay } = spatialCapabilities(stacItem, {
  geometrySource: "extracted", category: "imagery"
});
if (imageryDisplay.eligible) {
  // imageryDisplay.links is the same one-link list used for Geoportal links_s.
}
```

For incomplete drafts, a review adapter can supply only validated `geometry`,
`properties` and `assets`; no ID, acquisition time or successful `buildItem` is
required. Pass null geometry when none is validated. Preserve absent asset URLs
as absent rather than inventing URLs. Missing fields produce ineligible display
with reasons. The classifier does not validate geometry/bbox consistency: the
adapter must validate those before calling it. Context affects meaning only,
never relaxes the legacy imagery-display gate, and is not persisted into STAC.

## Publishing confirmation and saved credentials (deployed 2026-11-07)

**Publish to STAC** automatically prepares and validates the publication plan.
The summary shows the destination, collection, item count and access exposure.
**I agree and publish** is the single final authorization, including any clearly
disclosed create-only source thumbnail writes. Publication details are expandable;
no preliminary metadata-review checkbox is required for publication. Offline
catalog downloads retain their separate review acknowledgment. Conflicts stop
planning without changing drafts or remote records.

Saved cloud keys are reused for the same signed-in account and storage scope,
including after the encrypted credential store reloads. Failed saved-key requests
are not silently retried anonymously or described as absent.
Decryption failures report a persistence error without removing the registration
or exposing credentials. Configured S3 service-role sources still ignore personal
keys. Registration is not proof of current storage access; the user's live
listing and extraction have not yet been verified for this revision.

Release `publish-keys-20261107` overlays only the Studio frontend,
`server/sources.mjs` and `server/storage-keys.mjs`. The 307,150-byte transfer was
SHA-256 verified (`26ab21075d5bcf8841fa5eb07983b9d7240ed408f44162366d96b8652c4e027e`).
Candidate and live-container file checks and isolated saved-key reuse checks
passed. Public HTML, JavaScript/CSS hashes and session health were verified;
anonymous extraction remained rejected with HTTP 401. Geoportal and the worker
image remained unchanged. No stored credentials or catalog records were altered.
Build/typecheck, 40 focused tests (one native Docker test skipped), and four
desktop/phone publishing/conflict browser checks passed. Rollback images and
Compose configuration are retained in the release backup directory.

### Local diagnostic revision (not deployed)

S3 `AccessDenied` is a permission/policy denial, not proof of an invalid saved
key. During source-thumbnail preparation, errors identify `HeadBucket` (region
check), `HeadObject` (source version or existing thumbnail), `GetObject` (existing
thumbnail verification), or `PutObject` (create-only write). They show the related
IAM action to investigate, not a claim that one missing grant is the proven
cause. Bucket policies, explicit denies, prefix conditions and KMS requirements
can also apply. A missing thumbnail can return 403 rather than 404 when listing
permission is unavailable. Denied writes stop without a follow-up read masking
the original operation; catalog publication has not started from that attempt.
Earlier attempts or earlier thumbnails in the batch may already have effects.
Invalid-key/signature/token responses remain distinct from permission denial.

### Registration and receiver failure investigation (2026-11-07)

Synthetic desktop/phone browser checks preserve mixed-case S3 credentials in the
registration POST, clear them after successful registration and omit credentials
on refresh. This does not validate physical-phone paste/autofill or establish the
cause of a real-device `AccessDenied`.

Geoportal's application log at 18:25:35 reports a missing `geomCRSField`
configuration and then failure to create the first item for the reported S3
batch. The latter is the item indexing failure branch; the CRS warning alone
does not establish causality. Bounded receiver/index log inspection did not
recover the underlying index rejection. The unauthenticated HTTP cluster-health
probe was unavailable (curl exit 52); TLS/authentication were not bypassed.
No batch was resubmitted and no catalog/configuration was changed.

Locally, Studio now extracts only recognized index error types from Geoportal's
`detail` response array and presents their diagnostic category. Raw reasons,
document fragments and unknown error types are not exposed. This error-reporting
change is not yet deployed and does not fix the receiver's indexing failure.

### Point imagery compatibility repair (deployed 2026-11-07)

The six items in receipt `<test-receipt-id>` have Point
geometry and zero-area bounding boxes. Geoportal's STAC preprocessing generates
an `envelope_geo` area envelope from the bbox when that field is absent.
Inspection of the deployed `StacHelper` bytecode confirmed the same
`FIELD_ENVELOPE_GEO` absence check and envelope construction; no receiver code
or configuration was changed.
A no-write probe using the deployed OpenSearch 2.19.4 geometry indexer reproduced
`at least three non-collinear points required` for a zero-area envelope and
successfully indexed a Point and an ordinary area envelope. It did not connect
to or change the index; temporary probe source was removed.

Studio now supplies a derived Point `envelope_geo` for valid point items with
zero-area bboxes, preventing the receiver's invalid area-envelope conversion.
The original STAC geometry, bbox, properties and collection extent are retained;
no footprint or area is fabricated. Imported receiver fields cannot override
the derived value. Polygon behavior and invalid point/bbox rejection remain
unchanged. All 61 Geoportal backend tests and build/typecheck passed.
The original receiver error response was not retained, so live publication of
the six items is still needed to confirm that no additional indexing errors
remain. The failed batch has not been resubmitted.

Release `point-geoportal-20261107` persistently overlays only
`server/geoportal.mjs` (68,441 bytes; SHA-256
`29e69212f8f53a534521ac4d3752cf8386003d16e5139733aad46ba24f9e9953`).
Transfer, candidate image and live-container payload/hash checks passed.
No running imports were present before activation. Studio health and unchanged
frontend HTML were verified through the public HTTPS URL; anonymous publication
remained rejected with HTTP 401. Geoportal container, worker image and frontend
were verified unchanged. Rollback image and Compose configuration are retained.
This rollout includes the Geoportal error-category diagnostic in the same
module, but not the separate S3 diagnostics in `server/sources.mjs`.

## Working solution (2026-11-06)

The user confirmed the pilot workflow works. Geoportal remains the viewer;
Studio publishes STAC metadata and streams protected assets behind the scenes.
Viewers use Geoportal's existing Enterprise Portal sign-in, not a second Studio
login. No imagery service is required.

Studio's **Asset access & viewer groups** summary (**Assets: private viewing · publisher only**, or
**· publisher + N group(s)**) describes the audience for new private
asset links, not the current user's sign-in status. It names the publisher alone
while signed in when no additional groups are selected. **Show settings** reveals
the private-viewing switch. Once it is enabled, **Load my ArcGIS groups** lists
available groups without selecting them or changing access.
Being signed in does not grant every Portal user access to those assets.

![Private imagery architecture](private-imagery-architecture.png)

[Vector diagram](private-imagery-architecture.svg) ·
[Editable diagrams.net source](private-imagery-architecture.drawio).
Regenerate the vector and editable files with
`node scripts/render-architecture.mjs`; regenerate the PNG from the resulting
SVG before distributing a diagram revision. The diagram is a logical overview,
not a deployment inventory or a replacement for the acceptance evidence below.

### Request and trust boundaries

1. The publisher connects private storage through Studio's private connection
   flow. Studio encrypts the saved credentials server-side; they are not placed
   in STAC, browser URLs or exports.
2. The publisher enables private Geoportal viewing in **Review metadata → Asset access & viewer groups**,
   optionally selects additional Portal groups, reviews the policy and explicitly
   confirms publication. No group selection means publisher-only.
3. Studio publishes STAC with signed, destination-bound asset references pointing
   to `/geoportal/studio-assets/`. These references identify permitted objects
   and the configured audience; possession of a link is not viewer authorization.
4. Geoportal's installed browser hook uses the existing Portal credential to
   bootstrap an asset-only session through a same-origin POST. Studio verifies
   that credential against the configured Enterprise Portal. The resulting
   cookie is HttpOnly, Secure and SameSite Strict; the in-memory session lasts
   at most five minutes.
5. Nginx routes the asset prefix to Studio. Before each protected read, Studio
   verifies the current Portal identity and audience, then reads the object
   through the publisher's saved storage adapter and streams it to the browser.
   The publisher need not keep a browser session open.

Catalog visibility, viewer authorization and storage access are independent.
Metadata visibility does not grant imagery access, and Portal sign-in does not
grant direct Blob access. The registered ArcGIS Server cloud store is not used
by this solution; its credentials are not imported or extracted. The pilot pilot
uses a separately saved Studio storage-account key. This is not a claim that
every storage provider or Geoportal version has been validated.

### Viewer behavior

| Viewer | Private thumbnails | Private imagery and downloads |
| --- | --- | --- |
| Public / signed out | Blank | Denied |
| Signed in and authorized | Visible | Allowed |
| Signed in without access | Blank | Denied |

Metadata remains subject to catalog visibility in all three cases. Authorized
viewers are the publisher or members of explicitly selected same-organization
groups; there is no implicit administrator bypass.

The blank-thumbnail behavior is implemented in Studio, not a Geoportal UI patch.
Only a bridge GET image request with a valid signed thumbnail reference matching
the requested object receives a transparent GIF body on an authorization
401/403. The denial status is preserved and no storage read occurs. Downloads,
originals, range/HEAD/info/API requests, invalid links and provider/storage
failures retain their normal errors. Responses are private and non-cacheable.
The browser console may still report the HTTP denial.

### Setup and operating procedure

Use the [integration package](../integrations/geoportal/README.md) for the exact
configuration schema, proxy rules, hook installation and rollback requirements.
Configuration must pin the intended destination, asset base, Enterprise Portal
and organization. Never expose Studio editor/admin APIs through the asset route.
The installed hook is validated against Geoportal 4.0.0 AMD: its `custom`
package mapping must load before the hook startup dependency, otherwise Dojo
can incorrectly request the hook from the ArcGIS CDN.

For publication, save the source connection privately, load imagery, set
**Asset access & viewer groups**, review metadata and confirm the exact catalog destination.
Keep canonical Pro URLs disabled for this browser bridge workflow. Read back
the stored item and confirm preview, thumbnail and data links use the bridge
prefix. Storage selection, extraction and sign-in do not themselves publish.
Portable exports and ArcGIS Pro canonical-URL access remain separate workflows.

After restarting Studio, reload Geoportal to establish its new memory-only
asset session. Save unsaved Studio workspace changes before refreshing its UI.
If a protected link is copied to a fresh browser, open Geoportal and sign in
first; the link alone is not a credential. Removing the saved storage connection
stops future reads. Sign-out, expiry or failed Portal verification blocks new
reads; already delivered bytes and ongoing streams cannot be recalled.

For an approved update, preserve configuration, state, credentials and a known
rollback image. Verify the archive/manifest and the actual running HTML and asset
hashes; retain complete old static asset graphs for open clients. Recreate only
the approved service. A Studio-only update must not edit or restart Geoportal.
Reconcile uncertain command outcomes before retrying transfers or publication.

### Acceptance evidence and remaining limits

User confirmation covers the working signed-in Geoportal experience. Live checks
also verified persisted bridge URLs for both OAM pilot items, real TIFF/JPEG
byte-range reads, anonymous transparent thumbnails with HTTP 401 and zero-alpha
pixels, denied anonymous original reads, and successful Geoportal startup.
The Studio-only rollout left Geoportal's container identity and start time
unchanged. Focused backend and desktop/phone Chromium-emulation checks cover
the access controls and actual thumbnail response handler.

A full live selected-group/nonmember/revocation matrix remains unverified;
automated policy tests do not establish that acceptance. Safari and physical
phone behavior were not established by Chromium emulation. The bridge does not
add TIFF rendering, package ZIP delivery or an imagery/map service.

### Lessons for future Pocket Agent work

- Prove the consumer's complete path: publication, stored links, sign-in,
  preview and original bytes. Extraction success or HTTP 200 is not enough.
- Separate identity, catalog permissions and storage credentials. A registered
  store is not evidence of a usable raw-file gateway; never extract its secrets.
- Respect the requested product boundary. Keep viewing in Geoportal and private
  access configuration in Studio; do not substitute a separate download app.
- Preserve explicit approval boundaries and existing deployments. A scoped
  Studio change is not permission to modify Geoportal or cloud permissions.
- Reconcile delivery with hashes and observed effects. An empty successful
  remote-command result is not proof that a transfer or rollout happened.
- Keep diagrams concise, show signed-out versus authorized behavior, and
  regenerate all formats together. Independent review scores measure diagram
  fidelity, not completion of unperformed live acceptance tests.

These are project lessons and a basis for a human-reviewed reusable workflow,
not automatic changes to shared Pocket Agent skills or permissions.

## Historical investigation and deployment record

### Automatic account sources and S3 input rollout (2026-11-07)

The pilot Studio deployment ran `auto-account-sources-20261107`. Older browser-local remote
sources register automatically when the original browser opens Studio signed
in, without a migration confirmation. New remote sources also persist their
browser registration without **Save workspace**. This does not automatically
save current STAC edits. Partial registrations persist individually so retries
do not recreate account sources deleted elsewhere.

S3 key controls disable automatic capitalization and spelling corrections.
Rejected storage requests expose only an allowlisted AWS error code when
available, never keys or provider error bodies. Desktop/phone synthetic entry
checks preserve case and punctuation; the user's actual phone rejection remains
unconfirmed.

The build/typecheck and 25 focused backend tests passed. Eight focused browser
checks passed on desktop and phone. Nine verified chunks transferred a
317,780-byte overlay, SHA-256
`d0b404279f626f37e3f62d030cd6b56c4c507094fdd623f8d3c7afe460d4a86a`.
Image and live manifests, hierarchy/workspace checks, and temporary registry
persistence/isolation/deletion checks passed. The public page serves the new
bundle and phone input attributes, omits the manual migration control, and
anonymous registry access remains denied with 401.
External verification matched HTML and all 13 root assets, confirmed Geoportal
startup, and verified two anonymous thumbnails remain transparent denied images
while original asset reads remain denied.

Only Studio was recreated. Geoportal's container, image and start time were
unchanged; persistent credentials/state and old frontend assets were preserved.
Patch and backup directories are
`/opt/stac-ingestion-studio/patches/auto-account-sources-20261107` and
`/opt/stac-ingestion-studio/backups/auto-account-sources-20261107`. Retain
`age-stac-studio:before-auto-account-sources-20261107` and the saved Compose
file for rollback. No catalog records were published or modified.

### Account sources and import-error rollout (2026-11-07)

This rollout installed `account-sources-20261107`. Remote source registrations
persist in `/state/.studio-registered-sources`, isolated by the server-verified
organization and username. Only registration metadata is synchronized; device
files, inventories and STAC drafts remain browser-local. Older browser sources
required the deliberate **Save browser sources to my account** action on the
original browser. New remote registrations are saved to the account automatically.

The import-conflict notice was moved out of a permanently hidden support
container. A rejected review now displays its actual error instead of only a
console 409. Conflict prevention is unchanged; this rollout does not authorize
overwriting an existing collection or item and did not publish catalog records.

Nine verified chunks transferred a 317,652-byte overlay, SHA-256
`075461083bb01e7dd7e886fa7e97a464ac27d4c3594a5dde88b51bee3b5a85ec`.
The image and live manifests passed, including server entry-point and registry
module updates. Deployed synthetic checks verified registry persistence across
recreation of the registry instance, account isolation and deletion, using only
temporary test state. The public registry rejects anonymous requests with 401.
The build and 18 focused desktop/phone checks passed. External verification
matched live HTML and all 13 root assets, confirmed Geoportal startup, and
verified that anonymous thumbnails remain transparent denied images and
original asset reads remain denied.

Geoportal's container, image and start time were unchanged. Credentials,
existing state and old frontend asset graphs were preserved. Patch and backup
directories are `/opt/stac-ingestion-studio/patches/account-sources-20261107`
and `/opt/stac-ingestion-studio/backups/account-sources-20261107`; retain
`age-stac-studio:before-account-sources-20261107` and the saved Compose file
for rollback.

### Folder selection and filename metadata rollout (2026-11-07)

Follow-up source fix: the cloud extraction route now accepts the optional
`filenameTimezone: "UTC"` field sent by the source client. Listing and other
operations still reject it; identity and runtime overrides remain prohibited.
The original rollout omitted this route update, so UTC-enabled cloud extraction
failed before reaching the worker. The backend-only follow-up is deployed as
`cloud-filename-20261107`. Its 3,948-byte module transfer and deployed hash were
verified. Synthetic requests through the deployed handler confirmed that Azure
and S3 UTC extraction reaches the extraction adapter, invalid timezone values
and identity/runtime overrides remain rejected, and listings reject the option.
The 31 focused tests passed (one native Docker test skipped). Public Studio HTML
and session API return HTTP 200; anonymous extraction returns HTTP 401. Only
Studio restarted; Geoportal identity/start time/image remained unchanged.
Existing state, credentials, catalogs, frontend assets and worker image were
preserved. Retain the saved Compose file and
`age-stac-studio:before-cloud-filename-20261107` under the corresponding
`/opt/stac-ingestion-studio/backups/cloud-filename-20261107` release for rollback.
The user's actual 200-file batch was not rerun during deployment.

The pilot Studio deployment ran `folder-metadata-20261107-r3`. Cloud folders can be
selected recursively without opening each descendant; success notices are
green, while partial failures remain warnings. An optional source-level UTC
setting interprets recognized year-first timestamps anywhere in filenames as
acquisition-time candidates, preserving provenance and preferring embedded
metadata. Supported forms include separated ISO-style dates, compact
`YYYYMMDD` dates and compact `YYYYMMDDHHMMSS` timestamps. Multiple distinct
candidates are left unresolved; date-only names never imply midnight, and
ambiguous month/day-first dates are not interpreted. Unreadable image bytes
remain errors.

The 318,527-byte overlay updated the Studio bundle, source worker and extraction
worker. The build, 245 unit tests (5 skipped) and 8 focused desktop/phone browser
tests passed. The deployed worker extracted a synthetic image and verified the
filename-derived UTC timestamp and review candidate. Public verification
matched the live JavaScript/CSS bundle digests to the local build and returned
HTTP 200 for Studio HTML and its session API.

Two activation attempts stopped on overly broad manifest checks and rolled back.
Read-back confirmed the previous Studio and worker images, Compose context and
Studio health before the corrected rollout. The final rollout restarted only
Studio; Geoportal's container, image and start time remained unchanged. No
catalog records, stored credentials or persistent user state were changed.
Patch and backup directories are
`/opt/stac-ingestion-studio/patches/folder-metadata-20261107-r3` and
`/opt/stac-ingestion-studio/backups/folder-metadata-20261107-r3`. Preserve
`age-stac-studio:before-folder-metadata-20261107-r3` and
`age-stac-studio-extractor:before-folder-metadata-20261107-r3` for rollback.
The earlier failed-attempt artifacts are retained and were not activated.

### Expanded filename-date rollout (2026-11-07)

The extractor worker now recognizes common year-first date and timestamp
formats within filenames, including separated and compact forms. Multiple
distinct candidates remain unresolved; ambiguous month/day-first dates are
ignored, and date-only values do not infer a time. The eight focused filename
tests passed with the declared Python 3.12 and Pillow 11 versions in an isolated
test environment.

Release `filename-dates-20261107` updates only the `age-stac-studio-extractor`
worker image. The candidate image passed the full focused test file before its
existing `pilot` tag was advanced. Studio stayed healthy without a restart;
the live Studio HTML and session endpoint returned HTTP 200. Geoportal's
container and the Studio frontend were unchanged. The prior worker image and
deployment evidence are retained under
`/opt/stac-ingestion-studio/backups/filename-dates-20261107`.

### Development/staging publication review (2026-11-09)

The local/Tailscale Studio is development; the Azure Studio is staging.
Publication repairs must be delivered to both explicitly approved environments
and verified against one code/assets manifest, rather than assuming an Azure
rollout updated the local container. The local receipt for
`satellite-poc-s3-2` recorded a failed first item POST (HTTP 500), zero accepted
items, and a created collection. Its old backend lacked the point-envelope
compatibility fix; no failed records were automatically resubmitted.

Release `publish-review-20261109` is now live in both environments. The app and
extractor use the same source/assets manifest; architecture-specific image IDs
can differ. Live HTTPS HTML/JS/CSS hashes match, anonymous receipt access is
rejected, and fresh desktop/phone browsers start without exceptions. The build,
94 focused backend/source checks, six browser scenarios, eight filename cases,
and nine native raster/photo/video/point-cloud fixtures passed. Azure Geoportal
was not restarted and its saved publication receipts remained byte-identical.
Release parity is an explicit deployment policy, not an unattended rollout job.

Publication outcomes now have a persistent Calcite result notice outside the
shared dismissible notification slot, and the previously hidden receipt/results
container is revealed. Completion and partial failure remain distinct. Final
review supports selecting multiple draft items or all items and removing them
without deleting source imagery or published records. Workspace saving remains
explicit. Publishing requires only **Publish to STAC** and **I agree and
publish**; the catalog-download checkbox does not gate publication.

Generated `thumbnails/*_thumbnail.png` files are preview assets, not independent
imagery items. Source listings do not offer them for extraction even when their
original image is outside the current listing page. Existing inventories also
mark them ineligible. Genuine imagery items still require valid spatial
metadata; thumbnail generation does not manufacture a footprint.
Previously saved standalone thumbnail drafts are not silently deleted: select
them on final review and use **Remove selected**, then explicitly save the
workspace. Source imagery and published records are unaffected.

The SDM reference was revisited, including `OrientedImageryExtractor.py`,
`VideoImageryExtractor.py`, `LidarImageryExtractor.py`, and the no-ArcPy pipeline.
Its useful additional capabilities include vendor-specific camera orientation
and field-of-view derivation, plus point-cloud statistics/density. Studio now
implements the bounded profiles below; these are not universally validated.
Studio retains explicit
unknown geometry/time rather than adopting SDM's world-envelope fallback,
LAS creation-date acquisition assumption, or predicted thumbnail links.
See [SDM acs_stac](https://github.com/EsriPS/SDM/tree/main/scripts/acs_stac).

### Camera and point-cloud enrichment (2026-11-09)

New extraction reports retain these values through final review, workspace
save/reload, STAC export and reimport. Previously extracted drafts are unchanged;
re-extraction is deliberate and does not publish. Worker release
`camera-point-metadata-20261109` is live in both development and Azure staging
with the same full extractor/test manifest. Each candidate passed 18 metadata
cases (including real ExifTool/PDAL reads) and eight filename cases before the
configured worker tag advanced. Studio and Geoportal were not restarted; saved
publication receipts and frontend bytes remained unchanged. No libraries or
credentials were added. The 25,283-byte transfer archive was verified at each
destination with SHA-256
`a4f97d0ae58f8aa169ab1cc5d7b376f87e04c4160d1f68b145c4d00165d43545`.

Photographs use ExifTool to read DJI gimbal yaw/pitch/roll and Skydio
`CameraOrientationNED`. Skydio documents **roll, pitch, yaw**, unlike the
heading-first order in SDM's helper. Heading is normalized to 0-360 degrees;
pitch remains in the vendor NED convention (0 horizontal, -90 nadir), not an
implicitly converted ArcGIS oriented-imagery service convention. Explicitly
named quaternion components X/Y/Z/W can be converted; positional quaternion
arrays are retained for review without guessing component order. At gimbal
lock, independently indeterminate heading/roll are omitted. Malformed fields
produce warnings, not zero defaults. Magnetic GPS direction is not labelled as
true-north heading.

Horizontal/vertical FOV uses calibrated focal length in **pixels**, including
separate fx/fy, and the encoded image dimensions. Otherwise, 35mm-equivalent
focal length provides a labelled diagonal/aspect-ratio approximation, followed
by ExifTool's composite horizontal FOV if available. EXIF display rotation
swaps FOV axes for portrait orientations; mirroring remains a separate field.
Calibration resolution, rectilinear projection and lack of distortion/crop
correction are explicit assumptions. Camera position is still a point, not a
photographed footprint. No height-above-ground, accuracy or acquisition time
is fabricated.

LAS/LAZ/E57 use a **streaming full-point PDAL scan** to recompute min/max, mean,
sample standard deviation/variance and count for available coordinate,
intensity, return, classification and RGB dimensions. Classification counts
remain numeric source classes, not guessed class meanings. `pc:statistics`
uses the pointcloud extension fields; classification counts and calculation
provenance use `studio:` fields. Counts must agree with the confirmed point
count before committing any statistics.

`pc:density` is an explicitly labelled **all-points / horizontal bounding
rectangle** average in points per square metre. Projected linear units,
including feet, are converted to metres; geographic/unknown CRS or zero-area
rectangles do not receive a density value. This is not occupied-area, local
or pulse density and includes empty space/multiple returns. The scan keeps the
worker's existing isolation/resource limits and a 90-second PDAL subprocess
timeout; a failed or timed-out scan retains header metadata with a visible
warning, not success-shaped statistics.

Validation uses `tests/extractor-metadata.py` with
`STUDIO_TEST_METADATA_NATIVE=1` in the native worker, plus the existing filename
tests and source/workspace/export tests. Build/typecheck, 58 focused Node cases,
two phone/desktop extraction scenarios and the pointcloud extension schema
checks passed (the separate opt-in Node native fixture test stayed skipped).
Native cases embed actual Skydio XMP
in a JPEG and read synthetic LAS/LAZ/E57 through ExifTool/PDAL. These fixtures
do not establish compatibility with every vendor firmware or production file.
Reference: [Skydio camera metadata conventions](https://support.skydio.com/hc/en-us/articles/20866347470491-Skydio-X10-camera-and-metadata-overview)
and [PDAL streaming statistics](https://pdal.io/en/2.8.4/stages/filters.stats.html).

### Lazy cloud-tree rollout (2026-11-07)

The pilot Studio deployment ran `cloud-tree-20261107`, replacing the flat review batches
with native S3/Azure folder hierarchy listing. Opening a folder loads only its
immediate children; inline **Load more** appends to the same branch. Cloud
imagery starts unselected, and browsing preserves loaded branches, selections
and STAC drafts. The private-access summary now explicitly describes the asset
policy rather than appearing to report a signed-out session.

Nine verified chunks transferred a 312,173-byte patch, SHA-256
`0d07c0dee2876e8dd43a5fb5bd58daf49b94f08261c12526ab292d3dd54f20fc`.
The overlay includes the runtime `src/workspace.ts` so persisted cloud
inventories above 500 entries remain compatible with the server. Image and
live manifests passed; the deployed synthetic probe verified 2,507 immediate
S3 folders through delimiter-backed listing and a 2,507-file workspace.
These synthetic checks do not establish real-bucket credential acceptance.

The build, 44 focused backend/workspace checks and six desktop/phone browser
checks passed; one native Docker extraction check was skipped. External
verification matched Studio HTML and all 13 root assets, initialized Geoportal,
and confirmed the two existing anonymous thumbnails remain transparent 401
images while original-file reads remain denied. Geoportal's container, image
and start time were unchanged. Storage credentials, access rules, persistent
state, schedules and catalog records were not changed.

Patch and backup directories are
`/opt/stac-ingestion-studio/patches/cloud-tree-20261107` and
`/opt/stac-ingestion-studio/backups/cloud-tree-20261107`.
Preserve `age-stac-studio:before-cloud-tree-20261107` and the saved Compose
configuration for rollback. Previous frontend asset graphs remain available
for open clients; refresh Studio to use the new tree.

### Cloud-list pagination rollout (2026-11-06)

The earlier large-folder browsing update was deployed to pilot Studio as
`cloud-pages-20261106`. S3 and server-connected Azure Blob listings now use
provider-backed review batches rather than rejecting the entire folder at
2,000 entries. The separate 500-item collection limit remains. See
[large cloud folders](../INSTALLATION.md#large-cloud-folders) for navigation,
continuation expiry and the workflows outside this change.

The overlay preserves the previous asset graph and replaces only Studio.
The deployment verified its complete manifest and exercised 2,507 synthetic
S3 entries over six batches inside the deployed container. This is not a
real-bucket credential or listing acceptance test. Geoportal's container,
image and start time were unchanged; no storage credentials, access rules,
automatic-ingestion settings or catalog records were changed.

External verification matched the live Studio HTML and all 13 root assets,
initialized Geoportal, and confirmed both existing anonymous thumbnails remain
transparent 401 images while original-file requests remain denied.

Patch and backup directories are
`/opt/stac-ingestion-studio/patches/cloud-pages-20261106` and
`/opt/stac-ingestion-studio/backups/cloud-pages-20261106`.
Preserve `age-stac-studio:before-cloud-pages-20261106` and the saved Compose
configuration for rollback.

### S3 service-connection rollout (2026-11-06)

The S3 service-connection feature is deployed to pilot Studio. Nine digest-verified
chunks transferred the tested frontend and three backend modules; the overlay
image retains the prior static asset graph. The patch and backup directories are
`/opt/stac-ingestion-studio/patches/s3-service-20261106` and
`/opt/stac-ingestion-studio/backups/s3-service-20261106`. Preserve
`age-stac-studio:before-s3-service-20261106` for rollback.

The running image passed the full patch manifest and synthetic discovery-contract
checks. Public verification matched the new Studio HTML and all 13 root assets,
confirmed both existing anonymous thumbnails still decode as transparent 401
images and original requests remain denied, and initialized Geoportal. Geoportal's
container ID, image and start time were unchanged. No source credentials or
catalog records were changed by the rollout.

This is not yet a working S3 service connection: the live Studio has no AWS
workload configuration or approved S3 root. The user separately approved a
keyless trust plan using pilot's existing system-managed identity, a dedicated
single-tenant Entra application and an AWS role restricted to listing and reading
`sdma-source-data`. The bucket region is us-east-1 and default encryption is
SSE-S3. Container access to Azure instance metadata was verified without
requesting or exposing tokens.

Provisioning stopped at Microsoft Graph application creation with
`Authorization_RequestDenied` (insufficient privileges). Read-back confirmed no
application was created. No AWS trust provider/role, S3 root or credential mount
was created; no existing IAM users or keys were changed. Subscription Contributor
does not establish Entra application-management authority. Do not retry the denied
write or sign in again without a concrete authorization change.

The reviewed plan and reconciliation state are retained in
`.deployments/age-s3-trust-plan.json` and
`.deployments/age-s3-trust-state.json`. An authorized Entra administrator must
provision the application's resource/service principal and application-role
assignment to the specified VM identity, or make the required scoped authority
effective for the provisioning identity. Reconcile those IDs into the saved
state before resuming; never create replacement applications blindly.

The private credential-process helper is implemented and synthetically tested in
`server/aws-entra-credentials.mjs`, but is not activated on pilot. It pins the
expected issuer, audience, tenant, subject and token version before STS exchange
and requires expiring session credentials. Its stdout is only for the AWS SDK's
private credential pipe, never a diagnostic command or chat log. Runtime S3
listing, actual object reads and credential renewal remain acceptance gates.

The sections below preserve the sequence of decisions and evidence. Statements
such as "source-only", "blocked" or "unverified" describe their stage at the
time; use the working solution above for current operation.

Status: Studio and its Geoportal private-asset bridge are deployed to pilot.
Live backend TIFF/JPEG range reads and anonymous session denial are verified.
The user confirmed signed-in Geoportal viewing works, and both OAM pilot items
were read back with bridge-backed asset links. Live group/revocation acceptance
remains unverified. The separately approved Studio-only access UX and
blank-thumbnail update is deployed without modifying or restarting Geoportal.
The dated sections below retain investigation history. No imagery-service
publication or storage-policy change is included.

User scope correction: **Geoportal owns the viewing/download experience.**
Studio configures collection metadata and asset access; users should not need
a Studio download page or a separate Studio sign-in to consume Geoportal assets.
The locally tested standalone Studio asset page is a prototype, not an accepted
delivery of this requirement, and must not be deployed as its substitute.
An invisible backend byte gateway may still be necessary, but its actual
Geoportal-to-asset authentication contract must be established first. Current
Studio cookies, Origin/referrer checks and Server store registration do not
establish that contract. The previous Studio-navigation acceptance below is
superseded by this correction.

Priority update: Geoportal browser viewing and downloads come first. Pause
further Pro work. Server store registration is a candidate setup step, not
proof that Studio can consume the connection or serve files. Identify the exact
source and separately approve any registration before changing Server state.

## Selected Geoportal pilot

Read-only Azure discovery resolved the user's existing Geoportal storage:

- Subscription: `<subscription-id>`
- Resource group: `<resource-group>`
- Storage account: `examplestorage`
- Container: `private-imagery`
- Canonical base: `https://examplestorage.blob.core.windows.net/private-imagery`
- Anonymous Blob access is disabled at the account; container public access is
  `None`. No settings were changed.
- A bounded Blob listing using the interactive Azure identity and
  `--auth-mode login` was denied. This does not establish a lack of Owner/admin
  authority or a failure of Studio's existing storage credentials. Do not retry
  using keys or grant roles automatically. Inspect effective inherited/group
  assignments and the intended runtime identity before any access remedy.
- No ArcGIS Server registration has been created or verified. The supported
  raw-asset path from such a registration is still an investigation gate.
- An inherited-and-group-expanded role query at the container returned an
  unconditional subscription-level **Contributor** assignment. This is management
  access, not evidence of Blob read access or role-assignment authority. This
  query did not establish PIM eligibility, deny assignments, all effective
  permissions or the deployed workload's identity. No grant or credential
  fallback was attempted; the live workload read remains unverified.

## Approved browser policy and source implementation

The user selected **publisher plus explicitly selected pilot Portal groups**.
No default organization-wide or administrator bypass is authorized.

- Collection review offers an explicit private-browser option and a picker
  populated from the signed-in Studio account's Portal groups. Empty means
  publisher-only. The policy persists as non-secret workspace data and changing
  it invalidates publication review. The publisher's live membership is checked
  when preparing the group policy.
- Signed asset references bind the Studio publisher's organization/account,
  selected group IDs, exact source object and destination. The signature is
  not an access credential. Every byte/metadata/HEAD/range read revalidates the
  current viewer through Portal before touching source storage.
- Top-level asset navigation opens Studio's existing ArcGIS sign-in and a
  focused asset page, with a protected source-thumbnail preview when available
  and an original-file download. PNG/JPEG/WebP can display directly. TIFF, lidar
  and other originals without a thumbnail are downloads, not claimed browser
  renders. Each companion asset has its own link; package ZIP delivery is deferred.
- Existing origin-only version-1 links fail closed and need regenerated
  catalog links after an approved rollout. New automatic private links are
  explicitly publisher-only; the collection group policy does not widen
  unattended workflows.
- Existing saved storage credentials remain the backend adapter. No Server
  credentials, Pocket Agent tokens or new cloud credentials are exported.
  A deployed managed-identity migration remains a separate approval/design gate.
- This is source work, not a verified live pilot workflow. Geoportal's actual
  link presentation, runtime storage read and real Portal/group responses still
  require a live pilot. No production publication or deployment is included.

## Target workflow

One Geoportal STAC catalog supports two consumers:

- ArcGIS Pro discovers items through STAC and uses its own `.acs` connection
  to read canonical cloud-storage asset URLs.
- Browser consumers use an authenticated Studio access path. Geoportal's
  viewing/download controls remain the entry point. Any Studio backend must
  operate invisibly; native authenticated asset requests remain to be verified
  without modifying Geoportal.

Catalog visibility, asset authorization and publisher permissions are separate.
Interactive ArcGIS authentication should remain server-side and session-scoped.
Durable asset delivery cannot depend on the collection creator staying signed in.

## Stages and acceptance gates

1. **Establish the Geoportal pilot.** Identify one approved private store and
   representative asset. Confirm browser preview and original download behavior,
   using existing Geoportal links and only Studio implementation changes.
   Do not assume a new Geoportal integration or imagery service is available.
2. **Investigate registered connections.** Verify the selected pilot Portal
   identity and accessible data store items using supported authenticated tools.
   Inspect public Server API contracts for discovery and connection portability.
   Do not retrieve or decrypt Server credentials. Record whether a supported
   `.acs` reader exists in Studio's runtime before implementing upload.
3. **Prove the browser data path before registration.** Determine whether a
   supported Server operation can read the asset through the registered store
   without an imagery service. If not, use an explicitly reviewed Studio
   storage adapter; do not register a store solely to imply access it cannot
   provide. Server registration needs an exact store, supported authentication,
   read-only validation and separate mutation approval.
4. **Add registered-source discovery where supported.** Use Studio's own
   verified Portal session and effective privileges, not Pocket Agent tokens.
   Return only validated, non-secret source mappings. Restrict destination
   hosts and bounded requests; never equate item sharing with Blob permission.
   If supported discovery cannot provide usable connection information, surface
   that gap rather than pretending to import a connection.
5. **Choose and implement browser access.** Confirm the Studio-hosted entry
   point and collection authorization policy before adding access grants.
   Use an approved runtime storage identity or independently authorized viewer
   session. Test denied callers, sign-out, revoked access, range reads and
   complete original-package delivery. Keep canonical Pro URLs intact.
6. **Validate the Geoportal workflow.** Verify a signed-in authorized viewer can
   open a preview and download original bytes from the existing catalog entry;
   reject unauthenticated and unauthorized requests. Verify storage stays
   private, range reads and revocation. A signed URL or allowed Origin alone
   is not a user authorization check.
7. **Resume Pro integration later.** Preserve existing canonical-URL work,
   but defer `.acs` import and Pro-specific enhancements until the browser
   acceptance gate is satisfied.
8. **Validate and deliver separately.** Run focused domain/server tests,
   typecheck/build and desktop/phone interaction checks. Live checks require
   exact targets and supported access. Deployment requires separate approval.

## Investigation evidence

- Esri documents `.acs` as a binary ArcGIS Cloud Storage connection file.
  Pro supports provider-specific identity options; this does not establish
  a Node/Linux reader or portable embedded credentials.
- Registered Server data items have a privilege-controlled administrative API.
  Discovery is not proof of an exportable `.acs` or a generic raw-file gateway.
- Studio currently has a signed imagery-link rewrite during publication.
  Origin/referrer checks are not validation of the current viewer's identity.
  The Pro workflow must not silently replace canonical URLs with these links.
- Shared Azure runtime authentication is verified. The saved pilot Portal
  connection was renewed privately and live identity confirms administrator
  role with server-management and data-store-registration privileges.
  No suitable pilot MCP operations are exposed in this session; shared Portal
  REST reads were used for identity and federation inventory.
- pilot Portal search for `type:"Data Store"` returned zero items. One federated
  hosting server was found. This does not establish whether Server Manager has
  directly registered cloud stores. The shared REST tool cannot route Server
  administrative requests; no credentials were extracted to bypass this limit.
- Pro collection foundation adds an explicit, saved canonical-URL option to
  interactive publication. It bypasses signed-link rewriting before ISO/search
  fields are derived. Legacy workspaces and unattended workflows are unchanged.
- Static catalog ZIPs include a non-secret source-asset handoff with explicit
  unverified access and instructions for Pro cloud connections. No `.acs`
  importer or Server connection picker is implemented. The browser gateway
  now has source implementation and synthetic checks, not a live pilot result.
- Studio's extractor environment uses GDAL/Rasterio and other open-source
  readers; its manifest has no ArcGIS Pro/ArcPy runtime. No supported `.acs`
  reader has been established for this installation. A binary upload control
  would therefore be premature.
- Initial Linux browser checks could not launch because Chromium system
  libraries are missing. Validation moved to the host without installing
  system packages. The existing browser fixture's sample-entry control is
  hidden in the current UI; focused collection checks instead restore a
  synthetic workspace through the supported saved-workspace contract.

## Open decisions

- Supported registered-store discovery/portability on the actual Server version.
- `.acs` upload feasibility through an installed, supported reader.
- Approved durable storage identity (browser policy is now selected above).
- How the existing Geoportal presents a Studio access link.
- Protected Geoportal STAC API authentication compatibility in installed Pro.

## Validation results

- Production validation build and TypeScript checks passed.
- Focused domain, handoff, workspace and publication tests passed, including
  canonical URLs in derived ISO/search fields and legacy behavior.
- Desktop and phone-emulation browser checks passed for ZIP contents,
  publication-plan forwarding, invalidating review after mode changes, and
  saved-mode restoration. Browser checks ran on the host after the Linux
  launch failure. Screenshots were inspected.
- These are synthetic integration checks, not live Geoportal publication,
  an actual Pro `.acs` read, or authorized browser access to private bytes.
- Temporary browser-test services were stopped. No live application,
  Server data store, Azure resource or Geoportal configuration was changed.
- Geoportal-first implementation: focused server checks passed for the
  gateway, live-session/group rules, publication preparation, workspaces,
  source access, thumbnails and automation. Protected original/preview reads,
  HEAD/ranges, copied or tampered URLs, denied/revoked viewers, disabled
  accounts and unavailable Portal verification are covered with fixtures.
- Eight desktop/phone-emulation checks passed for group selection and saved
  policy, renewed review, access denial, protected preview decoding, original
  download, sign-in gating and local sign-out. The existing Pro collection
  mode regression checks also passed. A restored long group label exposed
  phone overflow; the picker now uses Calcite's supported compact selection
  display and viewport-bounded popup. Screenshots were inspected.
- The final production validation build and TypeScript check passed. The host
  lacked the native Vite binding, so the build ran in the Linux container and
  Playwright ran on the host against that build without replacing dependencies.
  The temporary browser listener on port 15183 was confirmed closed and its
  temporary log removed.

## Next investigation boundary

### pilot hosting inspection

The user approved inspecting pilot hosting for a same-origin gateway, with no
configuration changes. Azure sign-in was renewed privately after discovery
reported an organizational sign-in-frequency expiry.

- Azure inventory in subscription
  `<subscription-id>`, resource group
  `<resource-group>`, identifies the running Linux VM
  `pilot-vm`, public IP `108.142.141.118`.
- The VM has system-assigned managed identity
  `<runtime-principal-id>`. This is the runtime principal,
  distinct from the interactive Azure user and Geoportal viewer.
- An existing `GeoportalAssetGateway` CustomScript extension reports
  `Succeeded`. This is pre-existing infrastructure discovered during inspection,
  not a deployment performed by this work or evidence of working viewer
  authorization. Its settings and credentials were not retrieved.
- The runtime identity's container-scope role query, including inherited
  assignments, returned no assignments. This alone does not establish all
  effective access or justify a grant. Runtime credential selection, application
  behavior and an actual Blob read remain unverified.
- The account still reports `allowBlobPublicAccess:false`; its network default
  action is `Allow`. No network or storage setting was changed.
- A bounded guest inspection confirms active Nginx, application directory
  `/opt/geoportal-server`, and an existing `asset-gateway` directory. The
  inspected site routes `/geoportal/` and its STAC path to local port 8080.
  Directory presence is not evidence that the gateway is active or integrated.
  Source filenames, container identity and structural routing are being
  inspected without reading secret directories, extension settings or runtime
  environments. No application services were restarted or reconfigured.
- The running containers are a Geoportal/Tomcat application on loopback 8080,
  OpenSearch, and a separate raster-preview renderer on loopback 8001.
  Nginx includes raster-preview routes; this is pre-existing and has not been
  reviewed as an authorized private-asset path.
- The pre-existing gateway directory contains Java servlet/configuration/test
  sources and a browser script. The script explicitly obtains Geoportal's
  application token and uses an Authorization header for asset fetches; this is
  an application integration, not something reverse proxying alone supplies.
- Public checks find no script loaded by the current landing page and return
  HTTP 404 for `/geoportal/custom/asset-gateway.js`. A synthetic, nonexistent
  `/geoportal/assets/` identifier returns HTTP 302, not verified asset bytes.
  These observations do not establish that the servlet is deployed or absent,
  nor that an authorized user can preview/download an asset.
- The inspected servlet source requires a request principal plus any of
  `ROLE_USER`, `ROLE_PUBLISHER` or `ROLE_ADMIN`. It does not implement the
  selected publisher-or-explicit-Portal-groups policy. It maps bounded asset
  identifiers to configured objects and reads a backend SAS credential.
  This is source inspection only: no SAS/secret file was read, no credential
  design was approved, and no live storage request was made.
- The running Geoportal container has only an OpenSearch truststore bind mount
  in the inspected mount list; the application-directory reference search
  found no servlet/browser-script integration references. Combined with the
  live script 404, the source directory must not be treated as an active
  authentication bridge or an approved component to enable unchanged.
- Read-only hosting investigation is complete. A reverse proxy alone does not
  establish a viewer identity on ordinary asset links. No supported Studio-only
  path has been demonstrated. The user subsequently approved preparation of a
  minimal Geoportal-side authentication bridge alongside Studio. Deployment,
  backend credentials and storage changes remain separately reviewable. The
  single pilot publication remains blocked on this integration and actual
  authorized/denied byte-read verification.

### Prepared minimal integration contract

Status: source implementation built; not installed or published.
The scope expansion permits preparing a Geoportal integration; it does not
permit changing the running pilot application or enabling the discovered gateway.

**Recommended boundary:** retain the Studio-owned policy and byte-streaming
backend, add a small Geoportal authentication handoff, and expose the asset-only
backend through the existing Geoportal HTTPS origin. Do not expose Studio's
administrative APIs through this route. No imagery service or ArcGIS Server
storage registration is a prerequisite.

1. **Geoportal browser hook.** Integrate with the installed application's
   existing ArcGIS identity manager and sign-in lifecycle. Use its active Portal
   credential, not `appToken` (which is the separate Geoportal credential), to
   establish an asset-only session. The live `AppUser` source already uses that
   Portal credential when exchanging it for `appToken`. Do not read the
   remembered-token cookie, initiate a second Studio OAuth flow, persist another
   credential in browser storage, or put credentials in catalog URLs. If the
   Portal credential is unavailable, direct the user through existing Geoportal
   sign-in; do not silently substitute the Geoportal token.
2. **Asset-session bootstrap.** Propose a same-origin
   `POST /geoportal/studio-assets/session` accepting that Portal credential only
   in an Authorization header. Pin the permitted Portal, organization and
   Geoportal origin in reviewed server configuration. Require the exact Origin,
   do not follow authentication redirects, and verify the credential with the
   configured Portal's `sharing/rest/community/self` endpoint before creating
   a session. Never trust browser-supplied usernames, roles or groups.
3. **Isolated temporary session.** Use a distinct, host-only, Secure, HttpOnly,
   SameSite cookie scoped to `/geoportal/studio-assets/`; no Studio editor or
   operator session is created. Keep the upstream credential in backend memory
   only, expire the session no later than its verified upstream expiry and the
   reviewed short session limit, and fail closed on restart, expiry or Portal
   failure. The implementation must establish a trustworthy credential-expiry
   contract; a client-supplied expiration is not authoritative. Integrate
   asset-session deletion with Geoportal sign-out, cancel pending requests and
   clear protected previews. Test this lifecycle before enabling the route.
4. **Authorize each read.** Revalidate current Portal identity/group membership
   before original, preview, metadata, HEAD and range requests. Enforce the
   signed collection policy: same organization and either the publisher or an
   explicitly selected Portal group. No general administrator or ROLE_USER
   bypass. Recheck session validity after asynchronous identity verification,
   as the existing Studio implementation does.
5. **Stream through the same origin.** Route only the asset-session and signed
   asset paths to the backend. Original download and protected preview requests
   then carry the dedicated HttpOnly cookie without JavaScript attaching a
   token to every link. Preserve Range/conditional responses, safe filenames
   and private/no-store caching. Do not implement large-original downloads by
   buffering the entire TIFF in a browser Blob. Keep canonical source URLs
   separate from these application links for later Pro support.
6. **Keep storage authentication separate.** Reuse the Studio source adapter
   only with an explicitly approved runtime connection. The discovered servlet's
   SAS-based implementation and broad-role check are not adopted. No SAS/key
   retrieval, role grant or source-credential migration is approved by this
   preparation. Confirm a real runtime Blob read independently of Geoportal
   sign-in and of the interactive Azure user.

**Expected implementation surfaces for the reviewed patch**

- Studio gateway: introduce an explicit asset-only identity adapter and public
  path mapping; preserve the existing default behavior until enabled. Reuse
  policy validation and byte streaming rather than fork the old servlet.
- Geoportal integration package: a small application module and explicit
  startup/sign-out attachment for the installed version, with phone/desktop
  error handling using the application's existing controls. The exact patch
  must be reviewed against the live version before packaging.
- pilot hosting: an asset-only same-origin route to a reachable backend.
  The current tailnet Studio URL is not assumed reachable from the VM.
  Backend placement, exact upstream and independent health check are required
  deployment inputs, not invented configuration values.
- Publication: generate stable same-origin asset links only after capability
  and authorization checks pass; retain canonical storage provenance and bind
  publisher/group policy. Do not publish current Studio-navigation links as
  the corrected browser workflow.

**Acceptance and release gates**

- Synthetic tests must cover spoofed identities, wrong organizations, copied
  links, missing/expired sessions, selected-group removal, Portal outages,
  sign-out during an in-flight check, and absence of credentials in metadata,
  redirects and errors.
- The pilot pilot must demonstrate actual preview pixels and original bytes for
  the publisher and an authorized group member; reject an unrelated signed-in
  user and anonymous requests before storage access. Direct anonymous Blob
  access must remain denied. A publisher-only test does not prove group access.
- Establish that no second Studio sign-in or Studio download page appears, and
  verify large-original streaming/ranges without whole-file browser buffering.
- Before deployment, present the exact package/configuration diff, backend and
  identity/storage scope, outage impact and rollback. Preserve the current
  application image/configuration; rollback removes only the newly approved
  route/hook and restores that verified version. No existing gateway,
  preview renderer, storage policies or unrelated containers are removed.
- Publish one collision-checked collection only after the above live gates,
  then read back the collection, policy-bound asset URLs and ownership and
  provide the exact Geoportal entry for the user's manual review.

Remaining engineering unknowns are the installed-version browser lifecycle
attachment, trusted Portal credential-expiry verification, reachable backend
placement and its approved storage identity. They are explicit implementation
gates, not verified capabilities or permission to change infrastructure.

### Source build: Geoportal asset bridge

The user requested implementation after approving preparation of the minimal
integration. Source changes now include:

- `server/geoportal-assets.mjs`: explicit, destination-pinned optional bridge
  configuration, header-only Portal credential verification, memory-only
  asset sessions with a five-minute cap, path-scoped Secure/HttpOnly/SameSite
  cookies, Origin/header checks, bounded session creation and live identity/
  group verification before each read. There is no general role/admin bypass.
- `server/imagery-links.mjs` and `server.mjs`: reuse the existing signed policy
  and storage streaming adapter through a same-origin path for the configured
  target. Bridge requests do not redirect to Studio. Without bridge
  configuration the existing behavior is preserved.
- `integrations/geoportal/studio-assets.js`: an AMD hook for the inspected
  `AppUser` and identity-manager contracts. Startup/sign-in establishes the
  isolated cookie using the active Portal credential, not Geoportal's app token.
  Link clicks establish access before native navigation/download; no browser
  Blob buffers the original. Sign-out waits for pending bootstrap and revokes
  the isolated session before existing Geoportal sign-out.
- `integrations/geoportal/README.md`: installation/deployment inputs and exact
  startup dependency attachment. Loading the hook is an AMD prerequisite of
  AppContext creation, not a racing asynchronous custom initialization.
  The distribution allowlist includes the module, guide and shared policy
  validator; no private configuration or credentials are packaged.

The expiry gate is resolved in source by verifying the upstream credential on
every byte/metadata request instead of trusting browser expiration claims. A
server cookie can outlive a provider credential but grants no access after
Portal rejects that credential. The five-minute cap bounds local session
retention independently. Provider failures return a verification error, never
cached identity success. This is not a live pilot expiry test.

Remaining live gates are deployment placement/reachability, review and
installation of the startup dependency, approved source adapter/runtime Blob
access and actual publisher/group-member/nonmember acceptance. The old
Java/SAS gateway is not adopted or activated. No pilot configuration, Azure
permissions, runtime credentials or catalog records were changed by this build.

Build evidence:

- The focused identity, publication and gateway run passed 94 tests.
- After final changes, the bridge, existing imagery gateway and package tests
  passed 10 tests, including deterministic sign-out during an in-flight Portal
  verification, native navigation without a Studio redirect and target isolation.
- Production build and TypeScript checks passed. The existing bundle-size
  warning remains; no dependency changes were needed.
- Four host Chromium desktop/phone-emulation checks passed for sign-in
  restoration, decoded private previews, native new-tab preview, streamed
  original-download navigation, sign-out cleanup and signed-out denial.
  These use synthetic credentials/endpoints, not a live pilot sign-in.
  An initial dialog-wait deadlock and a popup fixture routing omission were
  corrected in the tests before the successful final run.
- A distribution archive was created under `.packages/`, with 7,569
  manifest-verified files, including the integration module and guide.
  Package ID:
  `stac-ingestion-studio-0.1.0-2026-11-06T07-50-56-712Z-2d3a28fe`.
  This is a local artifact, not a deployment or pilot publication.

### pilot pilot deployment attempt (2026-11-06)

The user explicitly authorized trying the deployment and end-to-end verification.
Read-only inspection identified the newly published collection:

- Collection `satellite-poc`; public STAC items endpoint reports five items
  owned in metadata by `operator@example.org`.
- All five items' original assets and available PNG/JPEG previews still point
  directly to private container URLs. Anonymous range requests returned
  `409 Public access is not permitted on this storage account.` No storage data
  was read or exposed.
- pilot VM `pilot-vm` has system-assigned managed identity
  `<runtime-principal-id>`. An inherited container-scope role
  query for this principal returned no assignments.
- Current Azure caller `operator@example.org`, object ID
  `<operator-principal-id>`, has an inherited subscription-level
  Contributor assignment. The built-in role's `NotActions` excludes
  `Microsoft.Authorization/*/Write`. Subscription role-eligibility instances
  returned empty; management-group inventory was denied, so eligibility or
  assignments above subscription scope could not be fully inspected.
- The explicitly approved least-privilege attempt to assign **Storage Blob Data
  Reader** to the VM managed identity at exactly
  `/subscriptions/<subscription-id>/resourceGroups/<resource-group>/providers/Microsoft.Storage/storageAccounts/examplestorage/blobServices/default/containers/private-imagery`
  was denied with `AuthorizationFailed` on
  `Microsoft.Authorization/roleAssignments/write`. No role was created.

No Azure role, VM, Nginx route, Geoportal image, credential, Blob, collection
or item was modified. Do not deploy the asset route or rewrite collection links
until the runtime read role exists; otherwise the new links would still fail.
Smallest unblock: an Azure principal authorized to assign roles must grant the
specific **Storage Blob Data Reader** role to the listed VM principal on that
container scope. Afterward, verify the assignment and a real private Blob read
from the VM before host deployment. Keep publisher-only authorization for this
pilot unless a group policy is explicitly selected; the public collection does
not include reviewed group IDs.

### pilot live contract inspection (2026-11-05)

The user authorized a single feasibility pilot and publication to pilot, not
changes to Geoportal or an imagery service. No pilot has been published:

- The verified receiver is
  `https://geoportal.example.org/geoportal`.
  Its public `rest/geoportal` response reports version 4.0.0, ArcGIS OAuth
  against the pilot Portal, and `supportsGroupBasedAccess:false`. That last
  flag describes catalog capability, not a bypass for asset authorization.
- The live `app/gs/widget/ItemCard.js` constructs asset links as ordinary
  `<a href=... target="_blank">` elements. The download link path does not
  append an identity assertion or attach an Authorization header.
- The live `app/context/AppUser.js` exchanges Portal authorization for a
  Geoportal application token. Its remembered browser sign-in is scoped to
  the Geoportal host and application path. It is not a Studio-host session.
  No actual user cookie or token was retrieved during this inspection.
- Studio is currently hosted on a different origin, the tailnet port 8450.
  Its public session descriptor confirms a separate server-side sign-in gate.
  A successful Geoportal login therefore does not establish a Studio asset
  session, even with the same Portal/client registration.
- This establishes a concrete integration gap, not a successful private
  download. Publishing the current Studio-session links would not satisfy
  the corrected requirement. A same-origin authenticated gateway/reverse-proxy
  integration is a candidate requiring separate host-configuration approval
  and proof of session validation; it has not been installed or validated.
- A fresh credential-free host Chromium session loaded the live pilot
  `ItemCard` module and exercised its actual `addLink` method against a
  browser-intercepted synthetic asset endpoint. The outgoing navigation was
  GET with no Authorization header and no asset-host cookie; a referrer was
  present. The synthetic endpoint returned 401. This verifies ordinary-link
  behavior only: it is not an authenticated user, private Blob or preview test.
  The browser was closed and no catalog/server writes were made.

The next browser gate is a real runtime read from the selected private container
and opening a Studio asset link from unchanged Geoportal. This is separate from
source-level tests. The current source adapter needs its independently approved
storage connection; the human's interactive Azure session is not that adapter.

Registered Server inventory remains optional investigation, not a prerequisite
for this Studio streaming path. The current shared connection tools cannot
execute its administrative endpoint. A future connector must use Studio's own
session and explicit endpoint validation; Pocket Agent credentials must not be
copied into it. Non-portable store information is not permission to extract
credentials or register another store.

### Registered cloud stores and deployment portability

The user has registered a private pilot Portal Data Store item titled
`GeoportalSTACBlob` (item `b13f484d06954193bad7050f3790224d`). Portal discovery
confirms the private item exists; it does not prove a live blob read or expose
the underlying connection credentials to Studio.

Keep the bridge deployment-host agnostic: configure its application URL,
same-origin asset route, ArcGIS Enterprise Portal URL and organization ID per
deployment. ArcGIS Online is out of scope and its known Portal hosts are
rejected. Each Enterprise Geoportal must present a compatible ArcGIS OAuth
credential, and its browser lifecycle must be reviewed. The current browser
hook was validated for the inspected pilot Geoportal 4.0.0 contract, not every
Geoportal version.

Do not treat registration as the bridge's data plane. ArcGIS Server cloud-store
registration supports Server workflows but does not itself provide the bridge
a general raw-object streaming endpoint or transfer its stored credentials.
The bridge must authenticate to storage independently using an approved
runtime identity and provider adapter. The user chose a separately configured
Studio storage-account key for this pilot because the pilot VM identity lacks a
Blob data role. The key must be entered via Studio's private source-connection
flow and is encrypted server-side; it cannot be copied from ArcGIS Server's
registered store. This avoids an Azure role assignment but has broader
account-level access than container-scoped managed identity. No key was
retrieved or entered in this work.

### Live deployment preflight (2026-11-06)

The user authorized deployment and end-to-end testing from Studio publication
through pilot Geoportal access. Preflight found:

- Azure identity `operator@example.org` can inspect the pilot VM and has subscription
  Contributor, but not `Microsoft.Authorization/roleAssignments/write`.
  pilot VM system identity has no assignment at the `private-imagery`
  container. This role is not required for the selected account-key approach.
- The pilot VM has Docker and Nginx but no host Node runtime or Studio image.
  Running containers are Geoportal, OpenSearch and raster preview.
- The currently running Studio backend is tailnet-only at port 8450. From the
  pilot VM, its tailnet hostname failed DNS resolution, so Nginx cannot use it as
  the bridge upstream.
- The ArcGIS Server cloud-store registration remains separate from Studio's
  encrypted storage-key store; no supported interface exposes the registered
  key as a raw-file proxy. Direct Blob hrefs in `satellite-poc` have not been
  rewritten.

No VM, Nginx, Geoportal, Azure role, storage, Portal item or catalog changes
were made. Live release is blocked until the Studio bridge backend and its
encrypted storage connection can be installed/reached on the pilot deployment.
Then verify a private Blob read, publish a pilot collection, read its links
back, and test signed-in authorized preview/download plus anonymous and
nonmember rejection.

The user approved a separate Studio deployment on the pilot VM for this pilot;
the local Studio remains a test instance. The Enterprise-only package was
rebuilt as
`.packages/stac-ingestion-studio-0.1.0-2026-11-06T10-30-25-173Z-8bb0193a.tar.gz`
(62,396,522 bytes, SHA-256
`6390c7a24f204d6827cd4fed82ee4bba31c5dedcd5ae18478fcce5bf9f3fab16`).
It has not been transferred or installed. Azure CLI can run commands on the
VM, but the current host-to-VM path has no approved artifact transfer: the VM
cannot resolve the tailnet Studio host, has no Studio image, and its identity
does not have Blob data access. Do not retrieve the Server's stored key to
work around this; after installation, the user will enter the storage key
separately through Studio's encrypted source-connection flow.

### pilot deployment and extraction repair (2026-11-06)

The transferred archive's SHA-256 and all 7,569 manifest files were verified
on the VM. Studio now runs as the isolated `age-stac-studio` container on
loopback port 5182, with private configuration in `age-stac-studio-state`.
HTTPS `/studio/` and its required API/static routes respond successfully;
Geoportal's `/geoportal/` route and root redirect remain unchanged. The
Geoportal browser hook and live private-asset publication are not yet verified.

The worker image `age-stac-studio-extractor:pilot` was built and its Rasterio
runtime checked. A user extraction failure exposed a deployment omission:
the package-specific Studio Dockerfile lacked the Docker CLI, despite having
the Docker socket mounted. The source checkout's Dockerfile already copies
the CLI from `docker:28-cli`. The package deployment recipe
`.deployments/age-package.Dockerfile` now uses the same pattern. The previous
Studio image is retained as `age-stac-studio:before-docker-cli`.
Release verification requires calling `createSourceWorker.check()` and
extracting a packaged GeoTIFF from inside Studio, not merely importing
Rasterio in a standalone worker.

The rebuilt live container reports Docker client 28.5.2 and daemon 29.1.3.
Both the constrained worker readiness check and extraction of
`coastal-a.tif` through `createSourceWorker` passed, returning geometry,
bbox, properties, asset metadata and a thumbnail. Studio HTTPS returned 200
after replacement. The user's two source files have not yet been retried;
this verifies the repaired launch/staging/cleanup path, not their metadata.

### Live private-asset bridge installation (2026-11-06)

The reported `unexpected endianess byte` errors occurred on published
`satellite-poc` records whose TIFF and JPEG assets still point directly at
private Blob URLs. Anonymous reads return HTTP 409, not imagery bytes; no
TIFF corruption was established. Extraction success did not complete the
private-browser integration.

The previously absent bridge configuration now pins saved pilot destination
`<saved-destination-id>`, pilot Portal and its verified organization. Studio's
working directory is `/state`; existing publication receipts, thumbnails and
automation directories were copied there before container replacement so they
survive subsequent restarts. Saved credentials remain in the existing volume.

The Geoportal image now includes `custom/studio-assets.js`, loaded as an AMD
startup dependency. Its served bytes match the packaged module. The previous
Geoportal image is retained as `age-geoportal:before-studio-bridge`; configuration,
startup and image identity are backed up under
`/opt/stac-ingestion-studio/backups/bridge-20261106`. Only Studio and the
Geoportal application container were replaced; OpenSearch and raster preview
were not restarted.

Live checks used Studio's existing saved publisher storage connection, without
displaying or extracting it: 16-byte reads from the Windhoek TIFF and provider
JPEG returned valid TIFF/JPEG signatures. Unauthenticated session creation is
denied. These checks do not prove an authenticated browser preview or map-layer
render. Historical records were not automatically rewritten. A reviewed
publication must enable **Enable private Geoportal viewing and downloads through
Studio**, leave canonical Pro URLs disabled, and verify persisted asset links
use `/geoportal/studio-assets/imagery/` before browser acceptance.

### Geoportal AMD package repair (2026-11-06)

The initial hook installation omitted registration of the `custom` AMD package.
Geoportal's Dojo loader therefore requested `studio-assets.js` from the ArcGIS
3.36 CDN, blocking startup. The corrective package-registration snippet is
prepended to existing `custom/custom.js` and derives the same-origin directory
from its script URL before startup loads the hook. The distribution allowlist
now includes this snippet. A regression covers custom application contexts and
rejects execution without an external script URL.

The repair was deployed by rebuilding only the Geoportal service, preserving
its prior image and custom script. Fresh anonymous Chromium desktop and phone
emulation both initialized AppContext and loaded the hook from the Geoportal
origin. The desktop run recorded no page errors or ArcGIS-CDN hook requests.
Authenticated preview, download and map-layer acceptance remains unverified.

Read-only STAC inspection found `satellite-poc` containing the Ghana
`oam-ghana-tamale-jisonayili` and Uganda `oam-uganda-kajude2` items. All six
preview, thumbnail and data asset URLs use the bridge path. These records are
persisted; no publication was retried during the loader repair. This is not
proof that authenticated images or map layers render.

### Asset access UX follow-up (2026-11-06, Studio-only deployment)

The user confirmed that signed-in viewing works on pilot. Studio now exposes
Asset access in Choose imagery rather than a collapsed final-review section.
Review and final acknowledgement show the selected policy, including viewer
groups, and offer a shortcut back to the controls. Private viewing remains
an explicit choice; no historical catalog records or defaults were changed.

The user excluded Geoportal changes. The proposed hook changes were removed,
leaving Geoportal unchanged. Instead, Studio serves a transparent GIF body
with the original 401/403 authorization status for bridge image requests whose
signed object matches the signed thumbnail reference. No storage read occurs.
Download, info, range, data-file and non-image requests retain textual errors;
storage and identity-provider failures are not concealed. Responses are
no-store and vary by Origin and Sec-Fetch-Dest. Fresh Chromium demonstrated
that a 401 image body decodes without a broken-image icon. This does not
remove Geoportal's image element or establish Safari behavior.

Focused browser checks exercise the actual Studio handler, not a mocked image
response: an unauthorized thumbnail decodes with alpha zero and HTTP 401,
performs no storage read, and returns real image bytes after authorization.
Desktop and phone Chromium emulation passed. The two existing pilot pilot
thumbnail links contain matching signed thumbnail references, so this fix
does not require republishing them.

The ArcGIS Server registered cloud store is not in this read path. Studio's
separately saved encrypted storage connection supplies Blob access; Enterprise
Portal identity and the signed publisher/group policy authorize each read.
Neither the registered store nor an imagery service provides this bridge.

The approved Studio-only update was deployed using nine digest-verified
transfer chunks after oversized Run Command scripts returned empty results
without applying changes. The new build context is
`/opt/stac-ingestion-studio/patches/asset-access-20261106`; backups are in
`/opt/stac-ingestion-studio/backups/asset-access-20261106`.
The overlay image retains the prior complete static asset graph and uses
`age-stac-studio:before-asset-access-20261106` as its preserved base. Keep that
image for future rebuilds. The running image's complete patch manifest passed
digest checks. Geoportal's container ID, image and start time were identical
before and after; it was neither edited nor restarted.

Live verification matched the served Studio HTML and all 13 root JS/CSS
assets to the tested build. Both published OAM thumbnails returned HTTP 401
with transparent GIF bodies to anonymous image requests; a fresh Chromium
context decoded both with alpha zero. Original TIFF range requests still
returned textual HTTP 401 errors. Geoportal initialized successfully.
The pixel probes used a stable same-origin document after checking startup,
not an authenticated browser or an assertion about Geoportal card layout.
The proxy adds a duplicate no-store directive, which is semantically harmless.
Reload Geoportal after the Studio restart to bootstrap its new in-memory
asset session. Save browser drafts before refreshing Studio for its new UI.

### Private-viewing refusal, recovery and activity log (2026-12-09, Studio-only)

Observation: publishing a batch of items read from a public static STAC catalog
returned HTTP 422, "A reviewed imagery or preview URL does not match an
authorized private source." Hypothesis, reproduced in fixtures but not against
the live service: Studio restored a saved private-viewing choice onto a batch
whose items were not read from the user's Blob or S3 sources, so the server
could not match their URLs to a connection.

Studio-only changes, no Geoportal edit:

- The interactive plan route now answers each private-viewing refusal with the
  error code `private_viewing`. When reviewed items fall outside the connected
  private sources the message gives the count and `details` carries the count,
  total and up to three item IDs. The automation API path and the rule that
  rewrites links for non-source items are unchanged.
- Studio offers **Use original links** on that refusal. It unchecks private
  viewing for the whole batch and requests a new plan; it never publishes.
- A saved private-viewing choice is restored only when a restored draft was read
  from an Azure or S3 source.
- **Studio menu → Log** records source, extraction, review and publishing events
  and problems, with a count of unopened entries, for the current tab only.
  Query strings, credentials and tokens are removed before an entry is stored.
- Asset banners and repeated explanatory text were shortened. No defaults,
  historical records, schedules or destinations changed.

Not verified here: a live static-catalog read, private assets, SDMA,
other users' thumbnails, or the outcome of the earlier 185-item publication
attempt. A restored batch that mixes public and private items still needs
either the missing connection or **Use original links** for the whole batch.

### Connection administrators and filename dates (2026-12-09, Studio-only)

Observations: only the account that completed Studio setup could add or edit
Geoportal connections, and some common filename date spellings were missed or
misread. Studio-only changes, no Geoportal edit:

- **Connections → Administrators** lets the operator name ArcGIS usernames
  and/or one ArcGIS group they belong to as administrators, after explicit
  confirmation. Administrators add and edit connections, run discovery and
  authentication checks and handle member requests. The administrator list,
  folder access and source setup stay operator-only. Authority comes only from
  Studio's own identity file and the person's own ArcGIS account and groups,
  checked on each connection change; a destination reporting "administrator"
  confers nothing. A group is a trust decision: anyone who can join it becomes
  an administrator.
- Filename dates now apply to rasters, video, lidar and single-file products as
  well as photos. This supersedes the earlier statement that day/month-ambiguous
  dates are ignored: `03-05-2026` is now offered as two candidates with a
  warning and is never guessed, while `15-01-2024` and `15012024` resolve.
- Recognized: ISO-style dates with one consistent separator (`-`, `_`, `.`, `:`),
  compact `YYYYMMDD`, unambiguous day-first numeric dates, English month names
  (`15Jan2024`, `January 15, 2024`, `2024-Jan-15`), month-only forms as month
  candidates, times joined by `T`, `_`, space, `-` or "at", compact `HHMMSS`,
  fractional seconds, and the zones `Z`, `UTC`, `GMT`, `±HH:MM` and `±HHMM`.
  A name such as `flight_15_01_2024_10_30_45.jpg` previously gave 2024-10-30
  and now gives 2024-01-15T10:30:45.
- Unchanged policy: embedded acquisition metadata wins; a timestamp without a
  zone stays a review candidate unless the source's UTC option is on; date-only
  and month-only values never imply a time.
- Not interpreted: two-digit years, compact `YYYYMM`, ordinal and ISO-week
  dates, epoch numbers, non-English month names, ranges, folder-path dates,
  hours-only zones, 12-hour clock times and mixed separators.
- The extractor runs in its own worker image, so this part reaches users only
  after that image is rebuilt and its tag advanced; a Studio image restart alone
  does not deliver it.

Verified in fixtures, a differential comparison with the previous grammar, a
fuzz run and the hardened extractor container. Not verified here: a real ArcGIS
organization's group membership, the operator's own filenames or any live
Geoportal.

## References

- https://developers.arcgis.com/rest/enterprise-administration/server/dataitem/
- https://enterprise.arcgis.com/en/portal/12.0/use/data-store-access.htm
- https://doc.esri.com/en/arcgis-pro/latest/help/data/imagery/create-a-cloud-storage-connection.html
- https://doc.esri.com/en/arcgis-pro/latest/tool-reference/data-management/create-cloud-storage-connection-file.html
