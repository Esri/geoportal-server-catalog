# Imagery workflow plan

## Product boundaries

The deployed ArcGIS-first update requires Studio sign-in through one approved
ArcGIS organization/Portal before these workflows open. The deployed verified-setup
update uses the deployment code to authorize ArcGIS app configuration and a
sign-in test before anything is saved. No operator username is typed: the
verified setup account becomes the shared-connections manager. Once setup
finishes, the operator chooses a publisher group; its members can then sign in
without waiting for that account.
The local Studio was freshly installed from package
`stac-ingestion-studio-0.1.0-2026-11-03T14-18-03-068Z-30271cfc`, without the
previous incomplete identity or any saved connections. The stopped previous
installation remains intact for rollback.
The operator uses the existing Studio owner role and no local password.
The operator's **Connections and setup** screen is independent
of Geoportal publishing sign-in and can repair pending destination authentication.
The deployed UI update moves Geoportal account status and sign-in into Connections
for all Studio members; shared-setting edits remain operator-only. The header
retains Studio sign-out, not a second Geoportal account action.
The OAuth client ID is non-secret; the app can remain private. Initial setup
requires only Studio's sign-in redirect; the extra Geoportal redirect appears
only when configuring an OAuth connection and does not replace Geoportal's own redirect.
There is no local Studio password or Geoportal-admin prerequisite for setup.
See [first-time sign-in](INSTALLATION.md#first-time-sign-in);
the deployer must still enter the provider/client settings, verify real ArcGIS
sign-in and finish setup. Existing registration can be reused if its provider
and Studio callback match; no new redirect was introduced.
The clean local installation starts without saved connections or enabled
integrations. After enrollment, the operator can add the first Geoportal without
a seed configuration. Previous imagery files and external Geoportal
services are preserved; storage and scheduled integrations are not inherited.
Offline exports are local file generation after Studio ArcGIS sign-in; they do
not require a Geoportal connection or Geoportal publishing sign-in.

Studio prepares imagery-backed STAC metadata for portable review and use.
**Review & publish** offers a complete catalog ZIP download and, when a
Geoportal destination is configured, a separate publication workflow. Downloading
does not publish to Geoportal or host imagery.

Sources are the foundation. Three separate tasks produce three separate outputs:

| Workflow | Input | Output | Does not imply |
| --- | --- | --- | --- |
| Sources | Storage location and access method | Scoped source and automatically loaded inventory | Uploading or cataloging files |
| Choose imagery | Discovered files | Selected files and extracted metadata drafts | Adding records to Geoportal |
| Review & publish | Metadata drafts | Reviewed batch for download or confirmed publication | Permission to publish |

Inventory is automatic, not a separate registration task. Geoportal remains the catalog/discovery layer.
Storage remains the asset-serving layer. This project does not modify Geoportal.

## Expanded source workflow

The optional Docker extraction path supports device, Azure Blob, S3 and server/NAS
when the worker and provider-specific runtime settings are configured. The
browser-only path remains available for device files. Blob and S3 use path-first
connections backed by scoped runtime read access, without browser cloud sign-in. See
[storage setup](INSTALLATION.md#server-and-nas-folders) and the
[native compatibility inventory](extractor/product-compatibility.json).
The product crawler groups supported scene components, Shapefile companions,
GeoPackages and File Geodatabases before extraction. It uses one STAC Item per
layer, except layers with image references, which produce one Item per unique
image row. Layer extent envelopes are explicitly labeled; source fields are
retained rather than guessed into unrelated STAC fields. Only references found
in the approved source inventory become image assets. Missing time or location
remains a review issue, not a value inferred from storage timestamps.

Studio owners can assign destination-scoped usernames to
deployment-approved Server/NAS folders from the contextual **Manage folder access**
action on server / NAS sources in **Sources**. Folder paths and
existing asset hosting mappings remain deployment-owned. Save checks readiness
and persists access rules; it does not ingest or publish imagery. Unsupported
runtime setup blocks new Server/NAS/S3 connection attempts instead of saving
plans. Folder grants manage Server/NAS access only; S3 requires
the extraction worker, an approved bucket/prefix, and an explicit AWS profile and
region in deployment source configuration. Previously saved plans are retained
for recovery and refresh after setup, not evidence of live access.

1. **Sources:** sign in to Studio with ArcGIS first. Device files can be reviewed
   locally; the offline STAC ZIP does not need a Geoportal connection or sign-in.
   Azure Blob uses its provider-specific access flow. For worker-backed remote
   sources, sign in to the selected Geoportal destination when prompted; approved
   roots are scoped to that account and destination, while storage permissions
   belong to the deployment runtime.
2. **Choose imagery:** select the batch. Device extraction explicitly confirms temporary
   upload; remote extraction conditionally reads the reviewed object versions.
   One isolated worker processes each file and removes its temporary copy.
3. **Review & publish:** retain source metadata and custom/standard extension fields,
   review explicit missing values, acquisition time, stable asset URLs and geometry.
   Photos may have a capture Point rather than an invented rectangular footprint.
   Save/reload preserves this metadata; no new extraction or publication occurs.
4. **Publish separately:** reuse that session, review and confirm the whole batch.
   Geoportal-only description/map links and ISO XML storage fields are derived at
   publication, not placed in portable STAC. Complete catalog ZIPs include linked
   ISO XML companions. Extraction facts, warnings and missing-field lists survive
   save/export/import; generation never invents missing source evidence.
   A fresh test import needs new collection and global item IDs. No existing-item
   repair, deletion, automatic retry or live Geoportal code change is included.

Before export, preflight summarizes technical-field presence and provides expandable
per-item core issues, native missing fields and warnings. Technical gaps are advisory:
exports remain available when core metadata is valid. This summary does not verify
asset accessibility or full extension-schema compliance.

The acquisition field shows filename evidence separately from UTC time. For
`DJI_20221005130918_0011_Z.JPG`, the filename gives `2022-10-05T13:09:18`;
the trailing `_Z` is not a time zone. Verify the camera’s offset before entering
UTC (for example, `2022-10-05T11:09:18Z` **if** the offset was +02:00).
Subseconds are optional; retain them when known, e.g. `2022-10-05T11:09:18.123456Z`.
If location is missing, enter only a verified WGS84 envelope in **west, south,
east, north** order. Longitude ranges from −180 to 180 degrees and latitude from
−90 to 90; negative coordinates and zero are valid. Out-of-range values are
not clipped. Missing or invalid bounds do not produce a footprint.

Acceptance: absent metadata is not filled with world bounds, modification time
or assumed rights; file read, metadata validity, catalog persistence/search and
consumer rendering remain distinct outcomes. Cloud connector fixtures are not
proof of live storage access. The temporary transfer limit and worker budgets
are explicit; unsupported formats or reader errors remain visible per file.

## Phase 1: implemented local-first path

### 1. Sources

Choose device folder/files, supply a name and optional existing hosting mapping
under **Asset hosting (optional)**, and
select files using a Calcite action invoking the browser's directory picker or
the Calcite file input. Preview the GeoTIFF count and verify that a representative
file can be read locally. This is not GeoTIFF validation or remote authorization.
Add the source to load its imagery automatically; save explicitly to retain metadata.
Delete a source from its library card after confirming its name and linked draft
count. This removes its local inventory, file references and all linked Studio
drafts, never the imagery files, approved server roots or Geoportal records.
Other sources and unrelated drafts remain. Save explicitly to persist deletion.
Cancel/Escape preserve the workspace; deletion is unavailable while work is busy.

Folder access is read-only and temporary. Folder handles and contents are not
stored. The individual-file alternative has file-name paths only; folders retain
relative subfolders. Reselect the original folder for inventories with subfolders.

Shared Azure Blob URLs use the read-only application backend described in README. Without
its configuration the UI explicitly reports unavailable access. Without the
extraction worker, S3 and server/NAS are unavailable; previously saved entries
remain unverified plans. S3 runtime profile, region, bucket and prefix are
deployment-configured, not managed through Sources folder access. Keys,
connection strings and SAS URLs are never collected.

Acceptance: defining a supported source loads inventory but creates no STAC records;
connection plans never display verified access. Unsupported folder browsers have an explicit
individual-file path, not an imitation directory picker.

### 2. Imagery

List images automatically with eligible files selected when the complete eligible
set fits the remaining draft capacity. Otherwise select none and show the limit;
never silently take the first 20. Let users uncheck images or use Select all /
Clear selection. Keep selections across navigation and source switching in the tab.
No upload or copy occurs. Local reselection merges by path and reports changes;
missing local references are retained but are unavailable until reselected.
Empty folders are reported without claiming a file read. Local fingerprints use path, size and modified
time; same-size/same-time replacements may not be detected. Blob refresh replaces
the listing with a current snapshot and uses ETags for version checks.

Acceptance: no Register action or duplicate file picker is required. Empty and
oversized TIFFs remain visible but cannot be selected; skipped formats are reported.
Repeating a local load does not duplicate inventory or drafts. Reconnection controls
appear when local access is absent, or when explicitly changing files.

### 3. Review & publish

Metadata extraction carries the imagery selection directly into review, without
selecting it again. In **Choose imagery**, select individual files or folders;
folder selection includes all eligible imagery below it. All ready images are
selected by default. Collections support up to 500 items, matching the per-source
inventory bound. Read GeoTIFF
headers, retain source/path provenance in the workspace, derive supported WGS84
envelopes and optionally map relative paths to HTTPS asset URLs. One independent
GeoTIFF is one item in this phase. Do not interpret separate bands as independent
scenes without review; SAFE/multi-file grouping is not implemented.

New items are added to the current draft. To start with an empty draft, choose
**Clear drafts** under **Collection items** and confirm. This includes items
hidden by filters and does not remove source files, published records or import
receipts. You can undo until reload; save the workspace to persist the change.
Changed files require removing their prior metadata draft before regeneration.
Extraction failures name their source file and remain selectable; successful
files are retained. IDs may require correction where different subfolders
contain identical basenames.

Review acquisition times, stable URLs and coverage in the existing editor.
Save incomplete drafts explicitly; saving rejects invalid/credential-bearing
asset URLs. The single download action creates a complete catalog ZIP containing
`catalog.json`, `collection.json`, item documents, linked ISO XML and generated
thumbnail bytes where available. Asset URLs remain unchanged; thumbnails in the
ZIP do not write to source storage.
Review and download share one screen. The download requires valid metadata and
one explicit authority acknowledgement, reset by any metadata/batch change.
Under **Publish or download**, the download acknowledgement does not publish or
host anything. Geoportal publication requires its own review and confirmation.
Expand **JSON preview** to inspect generated documents, or **Other ways to add
items** to import metadata, enter it manually, or load a sample.
**Choose imagery** opens a folder/file tree when a source inventory is selected; an empty
state directs users to Sources when none is available.
Partially entered coordinates are persisted as editor inputs; only a complete,
valid geographic bbox can be exported. Direct imports lock editing/navigation
and append their successful results together after all selected files complete.
Source provenance remains workspace metadata and is not silently promoted to an
unregistered STAC extension.

Acceptance: saved drafts survive reload; absent file access never appears as a
verified live connection. Repeat generation does not duplicate source records.
Saved drafts open directly in review. Removing the final item restores the empty
state without a stale preview or enabled download. Export does not upload files
or write to Geoportal. Geoportal connection management remains available separately
for source-access workflows; publishing controls are not part of this page.

## Blob and S3 connections

Choose the source type, paste the Blob container/folder URL or
`s3://bucket/prefix`, then select **Connect**. Studio derives a name when omitted
and loads the imagery list. There are no tenant/client fields, account pickers or
extra cloud sign-ins. Studio's existing session authorizes the request, while the
runtime identity reads storage. Refresh a saved source after reload.

Public containers and buckets are read anonymously first. If the path is private,
Connect shows **access key** fields for the selected type: Azure accepts a SAS token
(`sp` must include read and list) or the storage account key; S3 needs an access key
ID and secret. Select **Connect** again. The key is checked by listing the path, then
saved encrypted per user and per container/bucket, so refresh and extraction reuse it.
Re-entering a key replaces it. Keys are never returned, logged, stored in the workspace
or written to STAC. Paste the path without signed URLs. An inaccessible location
produces an error without saving a source or changing the entered path. Existing
bounds, conditional version checks and extraction cleanup remain enforced.
See [deployment setup](INSTALLATION.md#cloud-storage-connections).
Synthetic tests do not establish access to a user's actual storage.

## Read-only organizational Blob connector

This legacy optional frontend/backend remains available at the API level; runtime setup and live acceptance remain
separate. Users paste a container/folder URL. The backend restricts it to configured
roots, validates application Entra access tokens and the Imagery.Reader role, then
lists and reads through its managed identity. A path alone never grants access.
Every range read rechecks authorization, prefix scope and ETag. No browser tokens
are forwarded to Azure Storage or embedded in exported URLs.

Bound listing to 2,000 examined entries / 500 TIFFs and range requests to 1 MiB.
Header extraction has a 16 MiB total range budget per file. Distinguish empty
results, access denial, missing resources, changed blobs and unavailable runtime
identity. Tests use synthetic OAuth/storage fixtures; real runtime access has not
been established by them.

## Storage connector deployment acceptance

Connector code paths are implemented, but deployment configuration and live access
are not implied. For each enabled provider, define backend-owned credential
references, scoped roots/prefixes, read versus write capabilities and intended
consumer access. Pocket Agent sign-in is not authentication for a separately
deployed application.

Verify scoped listing and an actual representative workload read, record identity
and verification time, then persist the reusable source server-side. Avoid
unbounded traversal, arbitrary filesystem exposure and arbitrary URL fetching.
Treat access denial as a failed connection, not an empty inventory.

Add explicit upload/copy jobs only for approved destinations: quota/size checks,
conflict policy, checksums, durable job state, cancellation and partial results.
Retain a no-copy registration path for imagery already in place.

Acceptance: access evidence comes from the deployed backend identity. A storage
path or bucket URI is never assumed to be a consumer-accessible asset URL.

## Phase 3: durable catalog preparation and Geoportal handoff

Add resumable backend scans, content hashes/change tracking, scene-grouping
recipes, richer projection/raster metadata, temporal intervals and full STAC/
extension schema validation. Provide a spatial review using ArcGIS map components
when a map is introduced. Keep core validation, schema validation and asset-access
verification as distinct states.

The collection importer and separate Feature/FeatureCollection items endpoint
have been inspected read-only; see README for the two-file handoff and approved
optional batch publisher. Verify real user authorization and consumer access for
live acceptance. Use explicit approval, stable submissions, per-item results,
audit history and read-back verification.
No catalog endpoint or payload contract is inferred from the current default URL.

Acceptance: one real imagery item travels from source through inventory and
review into Geoportal, is discoverable there, and its assets are accessible from
the intended client. Only then scale formats and production batch sizes.

## Stored data, ownership and background work

Everything Studio saves on the server lives in an encrypted H2 database: Geoportal
connections, cloud and automatic-source credentials, sign-in settings, registered
sources, import receipts, account workspace copies and background-work results. See
[encrypted storage](INSTALLATION.md#encrypted-storage-h2). Without it Studio keeps its
earlier private files and logs that encrypted storage is off.

Sign-in is limited to the operator, the administrators and the members of the one
ArcGIS publisher group the operator chooses. Each registered source records the account
that added it, and each Geoportal connection records who added it and is shared.
Operators and administrators can list every account's sources, read-only, without keys;
publishers see only their own.

Reading a large STAC catalog and publishing a batch run on the Studio server as
background work. The page follows a small catalog for about 20 seconds and then hands it
to **Log → Background work**, where progress, the result and, for reads, **Cancel** stay
available for 24 hours. Closing Studio does not stop either. Background work keeps
credentials in memory only: a restart marks running work interrupted, and a publish also
ends with its 30-minute Geoportal sign-in. Recover with **Check result (no writes)**.
See [large batches](docs/PUBLISHING.md#large-batches-and-progress).

Acceptance: a catalog read or publish that outlasts its page still finishes and reports
in the Log after a reload; someone outside the publisher group cannot sign in; a
publisher never sees another account's sources or keys.

## UI and delivery

Use Calcite shell, panels, menus, forms, notices and controls consistently.
Sources is the opening task; advanced backend limitations remain visible without
masquerading as successful connections. Preserve the existing direct-import and
sample workflows within Review & publish. Save operations report storage failures and
never silently overwrite an unreadable prior workspace.

Keep the main screens action-led and concise. Put secondary explanations in
labelled information icons opening accessible Calcite popovers, not permanent text
walls or rows of help accordions. Keep help tappable (not hover-only), closable by
button/Escape/outside click, and readable without viewport overflow on phones.
Preserve focus and unfinished form values when help closes. Keep credential
warnings, plan-only status, blocking errors and export acknowledgement visible.
Provide detailed acceptance instructions as a separate PDF with versioned fixture
downloads, including two real aerial sources and deterministic synthetic edge cases.
The kit tests local metadata preparation, not live cloud access or Geoportal delivery.

Validate with an isolated build and desktop/phone browser coverage. Keep deployment
separate: do not activate source changes, restart the demo or modify Tailscale/
Geoportal routes without explicit authorization.

Normal builds now target `.build`; browser checks rebuild `.validation-dist`
automatically. Explicit release activation verifies and stages assets into `dist`
without overwriting existing asset content, retains the prior dependency graph
and HTML backup, and switches the entry HTML atomically last.
