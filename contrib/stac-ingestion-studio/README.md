# STAC Ingestion Studio

Prepare imagery metadata, review it, and export portable STAC catalogs.
Publish to Geoportal only when you explicitly confirm.

**1. Sources → 2. Choose imagery → 3. Review & publish**

Load a source, select files, then review missing metadata.
Optional hosting, source locations and coverage use expandable sections.
Help stays behind information buttons; upload and publication still require explicit confirmation.
Sign in from a centered ArcGIS account card; administrator setup appears only for unconfigured installations.

Open the **Studio menu** (☰) to the left of the wordmark for **Connections**,
**Settings**, **Log**, and **API**. API opens the explorer in a new tab. Connections provides Geoportal
accounts, shared connection management, and import history. In Settings, choose
**Light**, **Dark**, or **System** (the default). Your theme is saved only in this
browser; System follows device appearance changes immediately.

Resume the saved browser collection from Sources without reconnecting imagery just
to review existing drafts. Review filters show **All items**, **Needs attention**
or **Ready**, with a count for each state. Search matches title, ID and filename.
**Select items** opens contextual bulk tools; ordinary browsing hides checkboxes
and removal controls. Selection survives search/filter changes and shows hidden
selection counts;
**Select shown items** affects only the current filter, while removal and shared
acquisition-time editing apply to all selected items. Neither action changes
source files or published records. Bulk time edits require a valid UTC instant
and explicit application; use them only when the images share that exact time.
Generated thumbnails are shown locally without fetching private originals.
Saving remains explicit and stores one browser workspace, not a multi-collection
server catalog. **Resume review** reopens saved drafts; switching workflow tabs
keeps edits. After a successful extraction, catalog read, local import or sample
load, Studio asks before replacing or combining a nonempty review. **Start new
review** uses only the incoming items and resets the collection ID and viewer
settings. **Add to current review** keeps the existing edits and settings;
**Keep current review** discards the incoming batch. A failed read does not
clear the review. Previously saved draft items stay unchanged until you save.
To extract the same files or datasets again, select **Include previously
reviewed imagery for a separate review** in **Choose imagery**.

Removal presents the exact draft count before confirmation. **Undo last removal**
restores the last removed set, including when the collection becomes empty, until
reload or workspace/source replacement. Save remains explicit.

**Description, rights and discovery** lets you supply a known description, license,
keywords, platform, instruments and producer organizations without editing STAC
JSON. These optional gaps are visible, not invented. Source extension fields,
geometry and secondary assets remain intact. Editing producer organizations
explicitly replaces item providers with named producers; otherwise imported roles
are retained. Saved workspaces retain the reviewed fields. Collection export
aggregates providers/keywords and uses a common license only when every item
supplies the same value; mixed/missing licensing remains `other`.

ISO publishing now maps reviewed providers, license links, source creation/update
dates, sensor discovery keywords, ground sample distance and band descriptions to
structured ISO fields as well as retaining the full STAC technical metadata in
supplemental information. Acquisition time is not reused as a citation or metadata
creation date. Missing metadata is still missing; historical records are not
automatically repaired.

The Ready filter also checks the existing source-thumbnail prerequisite and
explains missing previews instead of leaving Publish silently disabled. Core
metadata can still be exported offline independently of that publishing check.

This review update does not add durable extraction jobs or a server-side
multi-collection library. Existing extraction time budgets, publication receipts
and automation checkpoints remain unchanged. Deployment and catalog updates
are separate from building this source.

In **Choose imagery**, **Select all** includes eligible files in unopened cloud
subfolders and subsequent pages, within the inventory and collection limits.
Selection only lists files. Extraction sends one file or dataset at a time; when
another read holds the worker, Studio waits and retries that entry for a bounded
period. **Cancel extraction** stops new requests, lets a dispatched read finish,
and keeps its validated drafts. The **extraction log** shows each outcome for the
latest run in that tab. **Download log** retains the timestamps, totals, and
sanitized entries as plain text. Switching Studio accounts clears this evidence
and discards an unfinished batch rather than adding its drafts to another account.
Save the workspace to keep drafts after reloading.

**Studio menu → Log** is available from every workflow. It lists what Studio did in this
tab, newest first: source connections, catalog reads, extraction, review and
publishing steps, with problems marked. A badge beside **Log** shows how many entries
are new; a red outline means at least one is a problem. **Problems only** filters the list;
**Copy**, **Download** and **Clear log** act on it. Entries keep the latest 200
events in the tab's session storage, drop query strings, credentials and tokens
before saving, survive a reload, and clear on sign-out or an account switch. The
Log is a convenience record, not a publication receipt: use
**Connections → Import history** for receipts.

**Background work** sits at the top of the Log. Reading a large STAC catalog and
publishing a large batch run on the Studio server, so you can close the tab or Studio
and come back: each shows its progress, and its result or problem, there. A small
catalog is followed on the page for about 20 seconds before it carries on in the
background. **Cancel** stops a read, **Review results** opens a finished read in
Review & publish, **Open import history** shows a publish's receipt, and **Dismiss**
clears finished work. Work is kept for 24 hours and belongs to the account that
started it. A Studio restart marks work that was still running as **Interrupted**;
with [encrypted storage](INSTALLATION.md#encrypted-storage-h2) the record survives
the restart, without it the record is held in server memory and is lost. A running
publish keeps its Geoportal sign-in in server memory only, so it also stops if that
30-minute sign-in expires: sign in again, then use **Check result** in import history
before publishing again.

## Automation API and MCP

The same source, review, portable export and plan/confirm publishing workflows
are exposed at `/api/automation/v1/` and `/api/mcp`. They inherit Studio's existing
ArcGIS user identity and Geoportal's separate publishing permissions. The HTTP
API accepts per-user ArcGIS OAuth bearer tokens; MCP clients use OAuth 2.1
authorization-code + PKCE with an interactive Studio consent screen. No password
grant, `generateToken`, service account or catalog deletion is exposed. See
[API and MCP contracts](docs/AUTOMATION-API.md) for token setup, client
requirements, confirmation and recovery.

## What is included

- ArcGIS organization sign-in and administrator setup.
- Approved server/NAS folders (the default), plus path-first Azure Blob and S3 connections when their runtime prerequisites are configured.
- Isolated extraction workers for imagery, photos, video and point clouds.
- Metadata review, previews, STAC export and optional Geoportal publishing.
- Encrypted server-side storage for connections, keys, receipts and background work; sign-in limited to a publisher group; clear ownership of sources and connections.

Photo extraction reads EXIF before preview decoding. High-resolution JPEGs up
to 250 million pixels use bounded draft decoding; larger photos keep extracted
metadata but omit the preview. Embedded GPS is a camera-location point, not an
image footprint.

Product extraction also discovers Shapefile, GeoPackage and File Geodatabase
layers through GDAL/OGR. It creates one Item per layer, or one per unique image
row when a layer contains image references. Layer Items retain all staged
dataset components and use a transformed layer-extent envelope when available.
Image-row Items retain the source fields and link only safe references found in
the approved source inventory. Missing dates, CRS or camera locations stay
missing and block incomplete Items from export or ingestion. Reader support is
bounded; it does not certify every vendor layout or imply imagery processing.

Cloud access, Geoportal connections and automatic updates need separate configuration.
Installing Studio does not enable a schedule or publish imagery.
Studio ArcGIS sign-in is required to use the app. A Geoportal publishing connection
and Geoportal sign-in are optional; offline STAC ZIP exports do not require them.
When an approved Geoportal uses the exact same ArcGIS Portal URL and OAuth client
as Studio, it connects using Studio's server-held session without a second sign-in
or callback. Geoportal must still verify the same username and publishing role.
Different providers, clients and Basic accounts keep their separate sign-in.
Signing out of a Geoportal does not sign out of Studio; automatic reconnection is
suppressed in that browser for 30 minutes, and **Connect with Studio account**
reconnects explicitly.

## Local spatial metadata review

`src/spatial-review.ts` exposes lazy `createSpatialReview(container, onSelect)`,
returning `update([{ key, item }], selectedKey)` and idempotent `destroy()`.
The caller supplies a visible, sized container and owns loading/retry and the
keyboard-accessible review list. ArcGIS SDK **5.2.0** accepts existing Calcite
5.2.0; newer SDK 5.2.2 requires Calcite 5.2.1. CSS loads automatically and the
asset-copy build hosts SDK/Calcite resources locally (validate a completed build).
Studio allows WebAssembly compilation with CSP `script-src 'wasm-unsafe-eval'`;
it does not enable JavaScript `unsafe-eval`. Reverse proxies must preserve that
permission for the review map.
The **blank WGS84 background** makes no basemap, imagery, Portal or source-asset
requests and receives no credentials; Studio sign-in is unchanged. Browser-local
graphics contain only keys and copied Point/Polygon/MultiPolygon geometry.
Titles use text-only status. Missing/invalid/unsupported geometry and longitude
spans over 180° are counted as not shown, never invented from bounds.
Limits: 500 items, 10,000 vertices/item, 50,000 vertices total.
Repeated updates with unchanged geometry/selection preserve the current view and
graphics; label edits update text without restarting navigation.

Focused checks: `npm run test:spatial-review`, `npm run test:spatial-review:browser`
and `npm run typecheck`. The browser check builds an isolated local harness,
checks graphic clicks/cleanup/errors, and blocks and asserts against remote requests.
Developer-docs MCP was unavailable; implementation uses official
[Vite setup](https://developers.arcgis.com/javascript/latest/vite/),
[local assets](https://developers.arcgis.com/javascript/latest/working-with-assets/)
and installed SDK types, with no private content sent to documentation services.

## Recommended deployment: Docker

Use Docker Engine on Linux, or Docker Desktop with Linux containers.
On Windows, run these commands from WSL2 (see [Windows](INSTALLATION.md#windows)).
Provide an HTTPS reverse proxy and an ArcGIS OAuth application.

**Security:** this deployment gives Studio access to the Docker socket.
That grants host-level Docker control. Use a trusted, dedicated deployment host.

### 1. Copy the configuration templates

Run from this source directory:

```sh
cp .env.example studio.env
cp config/sources.folders.example.json config/sources.local.json
```

Edit these values before starting:

| File | Setting | Meaning |
| --- | --- | --- |
| `studio.env` | `STUDIO_PUBLIC_ORIGIN` | Exact HTTPS URL, including its port; no trailing slash |
| `studio.env` | `STUDIO_IMAGERY_DIRECTORY` | Host folder to mount read-only |
| `config/sources.local.json` | `folders[0].assetBase` | Existing HTTPS URL for that imagery |

Keep `folders[0].location` as `/imagery`. This is the path inside Studio's container.
The host path may be different on every machine.

For the bundled aerial samples, use `<STUDIO_PUBLIC_ORIGIN>/aerial-test-v1/` as the asset base.
For other imagery, configure its existing hosting URL. Studio does not host arbitrary mounted folders.

### 2. Build and start

```sh
docker build -t stac-studio-extractor:1 extractor
docker compose -p stac-studio --env-file studio.env -f compose.example.yaml build studio
docker compose -p stac-studio --env-file studio.env -f compose.example.yaml up -d studio
```

Forward your HTTPS reverse proxy to `http://127.0.0.1:5182`.
The proxy URL must match `STUDIO_PUBLIC_ORIGIN`.

### 3. Complete first-time setup

1. Open the HTTPS Studio URL.
2. Retrieve the setup code privately from the deployment state.
3. Enter your ArcGIS URL and OAuth client ID.
4. Register the redirect shown by Studio, then select **Verify with ArcGIS**.
5. Review the account and select **Finish setup**.

The verified account becomes the Studio operator.
Do not put the setup code, passwords or tokens in chat or logs.
See [Installation](INSTALLATION.md#first-time-sign-in) for private code retrieval.

### 4. Connect imagery

1. For a configured remote source or Geoportal publishing, open **Connections → Add connection**. Enter the settings and select **Save connection**.
2. Select **Use this Geoportal**, then sign in if prompted. Offline STAC ZIP exports do not use this connection.
3. For Server / NAS folders only, choose **Manage folder access** from that source in **Sources**. Select an approved folder and Geoportal account scope, then add the Geoportal username.
4. Confirm **Save source access** for that folder.
5. In **Sources**, choose the provider, pick a configured location, and load imagery.

Studio fills its folder path, source name and data URLs. **Folder path** allows subfolders.
Missing access shows a sign-in or administrator action beside the picker.
**Connections → Open Geoportal** opens the configured catalog.
Each item's **Data link** lets you open or copy its asset URL.
The **Use this Geoportal** picker checks the selected connection's session.
Existing sessions show the verified account; otherwise choose **Sign in to Geoportal**.
Switching keeps other Geoportal sessions signed in. **Sign out** affects only the active connection.
Adding or editing settings uses a separate dialog and never publishes imagery.

For server / NAS sources, **Manage folder access** opens the operator's source settings directly.
Device folder/file sources are retired: they cannot be created, reselected or
uploaded through Sources. Existing device-source metadata and linked drafts remain
readable, editable and saveable; use a server/cloud source for new extraction.
Server folders are mounted on the Studio server, not the browser user's device.
In **Review & publish → Other ways to add items**, import STAC JSON, read a
GeoTIFF locally, enter metadata manually, or try the illustrative sample.
This does not upload or host imagery. **JSON preview** shows the generated
metadata once the draft is valid.

For Blob and S3, paste a container
URL or `s3://bucket/prefix` and select **Connect**. Names are optional. No tenant,
client ID, account discovery or additional cloud/Geoportal sign-in is required.
Public containers and buckets connect with just the path. For private storage, Connect
reveals access-key fields, like an ArcGIS cloud storage connection: an Azure SAS token
(read + list) or account key, or an S3 access key ID and secret. The key is encrypted on
the Studio server for your account, never shown again and never written to STAC or
exports. See [cloud storage setup](INSTALLATION.md#cloud-storage-connections).
For S3, deployment administrators can also configure
[approved service connections](INSTALLATION.md#approved-s3-service-connections)
using a renewable AWS workload identity or an AWS profile. Approved publishers
choose the connection in Sources without personal keys. The same scoped
connection supplies extraction and protected Geoportal asset reads; configuring
an IAM role name alone does not establish AWS trust.
Existing sources and drafts remain saved, including older personal-Blob metadata;
refresh now uses server access, not the retired browser sign-in.

A **STAC catalog or API** source is a public HTTPS catalog, collection or items URL.
**Read catalog for review** reads its metadata once; the new source
is listed under **Your sources** and in **Choose imagery**, where **Read catalog again**
can start a separate review or add items that are not already in review
(including any you removed). **Open review** returns to the current batch.
Only the name and URL are saved to your account, never items,
credentials or asset bytes. Assets stay hosted by the original catalog, and reading a
catalog does not publish, schedule or copy anything.

Server / NAS source access checks the folder and worker before saving folder grants.
It does not scan every file, verify imagery hosting or publish anything.

Source access, asset hosting and publishing destinations are separate:
reading a folder does not host its files, and selecting a Geoportal does not grant storage permission.
If a restored or edited catalog URL does not match a configured Geoportal,
use the inline **Choose publishing destination** picker. Only configured destinations
are offered. Choose **Publish to STAC** once. Studio checks the batch, resuming after
Geoportal sign-in if needed. The approval button names the action and the number
of eligible items, e.g. **Publish 2 items** or **Append 2 items**. **Cancel** returns to the unchanged draft
without writing anything.
Writes of generated thumbnails to source storage
require separate consent. Use **Connections → Import history** to
return to saved receipts without resubmitting an import.
For append rules, widening a collection's area and dates when items fall outside it,
and how to inspect an uncertain HTTP 500 without another write,
see [Publishing to a Geoportal collection](docs/PUBLISHING.md).
Offline exports remain available. Publishers (including group managers) can open
**Connections → Request a Geoportal**. A request sends the proposed URL and name
to the Studio administrators; it does not contact the server. Under **View member requests**
an administrator can review the URL, explicitly trust and save the connection using
the normal setup form, or dismiss it. Adding a connection does not assign
Geoportal roles, change Portal groups or give anyone publishing rights.

#### Who can sign in

Signing in with ArcGIS is not enough on its own: Studio admits only the people the operator allows.

| Role | Who | Can sign in |
| --- | --- | --- |
| Operator | The ArcGIS account that completed first-time setup | Always |
| Administrator | ArcGIS usernames and/or one ArcGIS group chosen by the operator | Always |
| Publisher | Members of the one ArcGIS group chosen under **Connections → Publishers** | While they stay in the group |

Studio shows the signed-in role in the account's sign-out tooltip. Only the operator sees
**Connections → Publishers**. Choose a group, tick the confirmation and select **Save publisher group**.
Choose **No group** to return Studio to the operator and administrators.

- Until a group is chosen, only the operator and administrators can sign in. Everyone else is told to ask the operator. Choose the group before inviting people, and again after upgrading from a Studio version that admitted every organization member.
- A group can only be chosen from the operator's own ArcGIS groups, but the operator need not stay a member afterwards. Anyone who can join the group can sign in and publish to Geoportal, so choose a group whose membership you control.
- Membership comes from each person's own ArcGIS account. A person removed from the group is signed out on their next request after at most a minute and cannot sign in again. Privileged actions, such as changing connections or approving an MCP client, check live.
- An ArcGIS outage never signs anyone out; Studio keeps existing sessions and checks again a minute later. A token that ArcGIS revoked is treated the same way until the Studio session expires.
- The [Automation API](docs/AUTOMATION-API.md) and MCP clients pass the same gate. An MCP client token keeps the role it was approved with until it expires.
- The group is part of Studio's identity settings: sealed in [encrypted storage](INSTALLATION.md#encrypted-storage-h2) when it is on, otherwise in the private `.studio-identity.json`. Change it here rather than by hand. Damaged settings make Studio refuse sign-in rather than admit anyone, until they are repaired.

#### Who can add connections

| Role | Who | Can |
| --- | --- | --- |
| Operator | The ArcGIS account that completed first-time setup | Everything an administrator can, and also choose the publisher group and the administrators, manage folder access and set up sources |
| Administrator | ArcGIS usernames and/or one ArcGIS group chosen by the operator | Add, edit and check Geoportal connections; review or dismiss member requests |
| Publisher | Members of the publisher group | Use configured connections; request a new one |

Only the operator sees **Connections → Administrators**. Choose a group, name people
(one ArcGIS username per line), tick the confirmation and select **Save administrators**.

- The operator is always an administrator and cannot be locked out.
- A group can only be chosen from the operator's own ArcGIS groups. Anyone who can join it becomes an administrator, so choose a group whose membership you control.
- Studio checks the signed-in ArcGIS account and its group membership on every connection change. A new administrator sees the controls after reloading Studio or signing in again; a removed one is refused at their next change.
- Authority comes only from this list and the person's own ArcGIS account. A Geoportal that reports an administrator role gives none, and Studio stores no passwords for this.
- Administrators cannot change this list, folder access or source setup, and gain no Geoportal roles or publishing rights.
- The list is saved with the publisher group, sealed in encrypted storage when it is on, otherwise as the `administrators` entry in the private `.studio-identity.json`. Change it here rather than by hand: damaged settings make Studio refuse sign-in until they are repaired.

#### Who owns sources and connections

Each thing Studio saves has one named owner, shown where it is listed.

| What | Owner | Who can see it |
| --- | --- | --- |
| A source added in **Sources** (server folder, Blob, S3 or STAC catalog) | The ArcGIS account that added it | That account. The operator and administrators can list every account's sources, read-only, under **Connections → All sources** |
| A cloud storage key or SAS token | The account that entered it | No one once saved: it is encrypted for that account and never shown again |
| A Geoportal connection | Shared: Studio records who added it and when | Everyone who can sign in can use it. The operator and administrators change it |
| Items Studio creates in Geoportal | The Geoportal account that published them | Geoportal's own access controls decide |
| Background work, import history and saved drafts | The account that started or saved them | That account |

- **All sources** shows each source's name, type, location, owner and dates, and nothing else. It never shows keys, and it cannot edit another account's source. Publishers do not see it and can list only their own sources.
- A source saved before Studio recorded owners shows "not recorded yet" until its account next loads its sources in Studio, which then records that account as the owner.
- A connection added before Studio recorded who adds connections shows "Added before Studio recorded who adds connections."
- An account can save up to 20 sources.
- Publishing runs as the Geoportal account that signed in. Studio assigns newly created, unowned items to that account through Geoportal's ownership API and never reassigns existing items.

## Run without a Studio container

A prebuilt package can run on Node.js 24.
The extraction worker still requires Docker with Linux containers.

See [native/package installation](INSTALLATION.md#native-or-package-installation).
Encrypted storage needs the JDK 21 and H2 jar that the Docker image already contains;
the installation guide lists the settings.

On Windows, Docker Desktop with WSL2 is the supported route. Native Windows
(Node.js 24, JDK 21 and the H2 jar) accepts drive-letter and UNC folder paths, compares
them without regard to case, and treats Ctrl+C, Ctrl+Break and closing the console as
shutdown requests. Windows cannot enforce file permissions for Studio, so the operator
must restrict the state folder and key file. The Windows runtime has not been run end
to end, so run an acceptance test first. See [Windows](INSTALLATION.md#windows).

## Keep your data

Studio stores settings and receipts in the Compose `studio-state` volume.
Back it up before replacing a deployment.
Do not use `docker compose down -v` unless you intend to delete that state.
Original imagery is mounted read-only.

Connections, cloud keys, sign-in settings, registered sources, receipts, drafts and
background work live in an [encrypted H2 database](INSTALLATION.md#encrypted-storage-h2)
in that volume. The default image turns it on. Keep its key apart from the volume
(a Compose secret, an environment value or Azure Key Vault); a generated key file
next to the data only stops a stolen database file, not a copy of the whole volume.
Back the key up with your secrets: without it the database cannot be read, and Studio
refuses to start with a different key instead of hiding the stored data. Take a snapshot
of the state volume before the first start of this release, because that start moves
the earlier connection, key and receipt files into the database and then removes them.

For a clean installation, use a new Compose project name.
Keep the old deployment for rollback. Do not copy its sign-in or schedule settings.
Saved browser drafts are separate from server state. With [encrypted storage](INSTALLATION.md#encrypted-storage-h2) on,
**Sources → Account workspace backup** also lets a signed-in user explicitly save
or load one account copy. Loading replaces the current tab, not the device save.
See [upgrades and rollback](INSTALLATION.md#upgrades-and-rollback).

## Development

```sh
npm ci
npm run build:check
npm test
```

Browser checks need Playwright's Chromium:

```sh
npm run test:browser
```

Builds go to `.validation-dist`, not the live installation.

For interface changes, use the [Studio Unslop skill](.github/skills/unslop/SKILL.md).
It records the design direction and the desktop, phone, and accessibility checks
for the Sources, Choose imagery, and Review & publish workflow.
The review readiness summary directs users to incomplete items; Connections
keeps verified account names readable on small screens. Light and dark action
contrast and keyboard-accessible labels are covered by the browser checks.
Collection items and the metadata editor share aligned desktop panel edges,
including when details expand, and stack vertically on phones.

The [Studio acceptance kit](public/test-kit-v3/READ-ME.md) includes synthetic
metadata and imagery fixtures for a dedicated test installation. Its URLs are
illustrative, not a deployed catalog or hosting service.

For branch publishing, commit source, tests, documentation, the lockfile and
example configurations. Local deployments, builds, dependencies, validation
output, runtime state and machine-specific configurations are excluded by
`.gitignore`. Keep credentials out of example configurations and notebooks.
Restore removed dependencies with `npm ci`; regenerate validation builds with
`npm run build:check`. Deployment archives are local artifacts, not standalone
source distributions: an incremental patch can depend on an existing base image.
Choose the destination repository and confirm its contribution and licensing
requirements before pushing. No project-wide license has been declared here;
the third-party sample and branding attributions do not license Studio's code.

## More information

**Review metadata → Asset access & viewer groups → Show settings** sets the audience before publication.
Enable **Private
Geoportal viewing and downloads through Studio** for assets covered by your
saved private Blob/S3 connection or an explicitly approved runtime prefix. Load your ArcGIS groups and explicitly
select additional viewers; an empty selection allows only the Studio publisher.
The publication review records the selected group IDs. Studio checks the current
Portal account and membership before each original, preview, range or HEAD read.
Being a Portal administrator or seeing catalog metadata does not bypass this rule.
Private viewing applies to the whole batch. If some reviewed items link to files
outside your connected Blob/S3 sources, such as items read from a public STAC
catalog, the publication check stops and says how many. Connect that storage in
**Sources**, or choose **Use original links**, which turns private viewing off
for the batch and checks it again; nothing is published. A saved private-viewing
choice is restored only for batches that include items read from your Blob or S3
sources. See
[If private viewing cannot cover the batch](docs/PUBLISHING.md#if-private-viewing-cannot-cover-the-batch).

The [Geoportal integration package](integrations/geoportal/README.md) provides
an opt-in same-origin asset session using Geoportal's existing Portal sign-in.
It is deployed on the AGE pilot, where the user confirmed signed-in viewing.
Other installations require separately approved and verified installation,
reverse-proxy routing and runtime storage access. With explicit bridge
configuration, signed links for that destination use the Geoportal asset route;
no separate Studio sign-in or download page is used. The module gates asset
clicks and clears its isolated session before Geoportal sign-out.

Without that configuration the earlier Studio sign-in/asset-page prototype
remains unchanged; it does **not** satisfy the Geoportal-only workflow and must
not be published as its substitute. PNG/JPEG/WebP previews require actual
protected image assets; TIFF/lidar need source thumbnails. Originals and
companions stream individually, not as a package ZIP or imagery/map service.
The bridge does not add a Geoportal TIFF renderer.

Storage credentials stay server-side in the existing source connection and are
independent of a viewer's session. Removing that connection stops future reads.
Responses use `private, no-store`; sign-out, expiry, disabled accounts, unavailable
Portal verification and removed group membership fail closed on subsequent reads.
Already downloaded files cannot be revoked. Existing version-1 origin-only signed
links are rejected: review and regenerate affected catalog links after rollout.
Automatic private-link generation remains publisher-only, not group-shared.
No ArcGIS Server store registration, credential extraction, storage permission
grant or imagery service is performed by this option. Initial bridge installation
requires the approved Geoportal hook; the later blank-thumbnail fix is
Studio-only and does not change Geoportal.

Enable **Keep canonical storage URLs** to prevent Studio signed-link substitution during
interactive Geoportal import. The canonical option is opt-in and does not change
automatic-update settings. Private-link viewer authentication is enforced
regardless of how the new link was created.
Catalog ZIPs include `arcgis-pro-access.json`, a non-secret source-asset manifest
and setup guide; it is not an `.acs` file or a hosted STAC API. Each Pro user
configures their own storage connection. This option does not grant storage
access or enable browser downloads. See the
[private-imagery solution and operations guide](docs/PRIVATE-ASSET-WORKFLOW.md)
for the architecture, setup, viewer behavior, acceptance evidence and retained
investigation history.

- [Installation, storage and troubleshooting](INSTALLATION.md)
- [Workflow details](WORKFLOWS.md)
- [Native product compatibility](extractor/product-compatibility.json)
- [Historical notes](docs/HISTORY.md) — reference only, not deployment instructions

The STAC logo is from [stacspec.org](https://stacspec.org/), under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
Sample imagery credits are in `public/aerial-test-v1/ATTRIBUTION.txt`.
Studio is independent; it is not an official STAC or Esri product.
