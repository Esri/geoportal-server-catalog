# Installation

Use the [README quick start](README.md#recommended-deployment-docker) for Docker.
This page covers configuration, native installation and recovery.

## Requirements

| Deployment | Requirements |
| --- | --- |
| Docker | Linux containers, Compose, HTTPS reverse proxy |
| Native | Node.js 24, npm, HTTPS reverse proxy |
| Extraction | Docker access and the locally built Linux worker image |
| Sign-in | ArcGIS Online organization or Enterprise Portal; public OAuth client ID |

Studio's ArcGIS session does not grant storage or Geoportal access.
Use one Studio instance per writable state directory.

## Optional account draft storage (H2)

**Save** still saves only in the browser. Account Save/Load is a separate,
explicit action: it replaces/loads one reviewed workspace snapshot per verified
Studio Portal, organization and username. It does not publish, migrate browser
data, or change any receipt, source registration, schedule or credential store.
Snapshots contain Workspace v1 metadata (including source inventory/provenance
and existing bounded preview metadata), not source imagery files. Keep tokens,
passwords, signed asset links and secrets out of all metadata and free text.
Limit: 8 MiB per request. There is no history or automatic conflict merge;
the last successful explicit save wins.

**Docker:** To opt in, create a local `compose.workspace.yaml` override:

```yaml
services:
  studio:
    build:
      context: .
      target: workspace-h2
    environment:
      STUDIO_H2_DIRECTORY: /state/workspace-h2
```

Add `-f compose.workspace.yaml` **after** `-f compose.example.yaml` to your
usual Compose build/up commands. The optional target includes JDK 21 and
checksum-pinned H2 2.4.240; the default image installs neither. The private
database lives on the existing persistent `studio-state` volume, never `/assets`.

**Native Linux/macOS:** Install a trusted JDK 21 (source-file launcher required).
Obtain `com.h2database:h2:2.4.240` from Maven Central; verify the jar's SHA-256
`29b70e427cc1c40cdc376283adbb0cc62853073797bb5fe5761f81fe73d57ce0`.
Set `STUDIO_H2_JAR` to its absolute path and `STUDIO_H2_DIRECTORY` to a
dedicated absolute directory on a local persistent disk, outside `STUDIO_DIST`.
Its parent must exist. Studio creates the leaf directory with mode `0700`;
an existing directory must be owned by Studio's process user, private and
dedicated to this database. Use Docker for Windows. Set `JAVA_HOME` if `java`
on the server's `PATH` is not that JDK. No runtime download is performed.

Studio opens/closes an embedded H2 file for each explicit operation: no TCP
service, H2 console, database password or external JDBC URL. One operation
runs at a time; a busy/unavailable store returns an error, never a browser
fallback. Protect files/backups at the OS/volume level (not encrypted by Studio).
Stop Studio before backing up/restoring the whole private H2 directory. Do not
open it in another process while Studio is serving. Unset `STUDIO_H2_DIRECTORY`
and restart Studio to disable account saves without deleting snapshots.

For isolated validation from a source checkout, set `JAVA_HOME` and run
`STUDIO_TEST_H2_JAR=/absolute/path/to/h2-2.4.240.jar node --test tests/workspace-drafts.test.mjs`.
This creates and removes its own private database and synthetic Studio sessions,
checks same-user recovery, user/org isolation, and independently queries the
file with H2 JDBC. It never uses the configured production database.

## First-time sign-in

Open the browser-facing **HTTPS** address before entering a setup code. If Studio
shows two different origins, check the scheme, hostname and port (`localhost`
is not `127.0.0.1`). The HTTP backend can serve the page but cannot complete
setup. Changing the code won't fix this. See [Local HTTPS setup](#local-https-setup).

Startup reports the setup-code file path, not the code.
**Native (local terminal):** From the Studio project folder, run
`node scripts/studio-identity.mjs setup` with the same environment as the running
server. If the server sets `STUDIO_IDENTITY_CONFIG`, use that same path; otherwise
the default is `.studio-identity.json` in its working directory. The `codeFile`
in the output should match the path in that server's startup message.

**Docker:** With the example Compose configuration, the code file is `/state/.studio-identity.json.setup-code.json`.
Use the active container, not a backup or an older installation.
In Docker Desktop, open that container's **Exec** tab and run
`node /app/scripts/studio-identity.mjs setup` to check the actual file path and expiry.

On a private administrator terminal, copy it out:

```sh
docker compose -p stac-studio --env-file studio.env -f compose.example.yaml \
  cp studio:/state/.studio-identity.json.setup-code.json ./studio-setup.private.json
```

Open that file privately. Enter its `code` value in Studio.
Delete the local copy after setup. Never share it or commit it.

Enter the ArcGIS URL and OAuth client ID.
Add Studio's displayed redirect to that OAuth application.
An approved Geoportal using that same Portal URL and client connects through the
existing Studio session; it does not need a second callback. Geoportal still
checks the account's publishing role. For a different OAuth registration, add the
separate Geoportal redirect displayed in Connections to that registration.
An ArcGIS `redirect_uri` HTTP 400 usually means the exact HTTPS URL, port or path
is missing from the application's registered redirects; do not disable callback
validation or replace the client with Geoportal's own application ID.
Choose **Verify with ArcGIS**, review the returned account, then **Finish setup**.

Verification alone does not save settings.
The verified account becomes the Studio operator.
Other active organization members can then sign in.
The operator can let others add shared Geoportal connections under
**Connections → Administrators**; see [Who can add connections](README.md#who-can-add-connections).
That list lives in the private `.studio-identity.json`, so it is backed up and restored with the rest of Studio's private state.

The setup code expires after 24 hours.
Before setup is complete, rotate it with:

```sh
docker compose -p stac-studio --env-file studio.env -f compose.example.yaml \
  exec studio node /app/scripts/studio-identity.mjs rotate-setup-code
```

A configured installation cannot be reset with a setup code.
There is no public reset endpoint or local Studio password.

## Server and NAS folders

The deployment administrator controls the `folders` allowlist in `STUDIO_SOURCES_CONFIG`.
Each entry needs an ID, label, runtime path and existing HTTPS asset base.
Use `config/sources.folders.example.json` as a template.

| Runtime | Example JSON `location` |
| --- | --- |
| Native macOS | `/Users/example/Imagery` |
| Native Linux | `/srv/imagery` |
| Native Windows | `C:\\Imagery` |
| Windows share | `\\\\nas\\share\\imagery` |
| Docker | `/imagery` |

Paths refer to Studio's machine or container, not the browser device.
Use canonical directories without symlinks or junctions.
Shares must already be mounted and readable by the runtime account.
Docker host folders must be mounted explicitly.

Studio owners assign usernames and Geoportal account scopes with **Manage folder access**
on a server / NAS source in **Sources**. Device, Azure and S3 sources do not show folder-access administration.
Signed-in owners can add their Geoportal account with one button instead of typing its username.
In **Sources → Local / server folder**, users select the folder by name. Its runtime path and data links are filled in.
Use **Folder path (advanced)** only when choosing a subfolder.
Rules are saved to `STUDIO_SOURCE_CONNECTIONS`, default `.studio-source-connections.json`.
Changes apply immediately. Existing `roots` entries remain deployment-managed.
Other overlapping rules can still grant access after one rule is removed.

Changing a folder path, asset mapping or destination URL invalidates its saved binding.
Review and remove the affected access rule before changing that deployment configuration.

The worker receives temporary copies through Docker copy, not host-path bind mounts.
It has no network, runs as non-root and uses a read-only root filesystem.
Its private input volume is removed afterward.
Normal failures also clean temporary files; process crashes may leave abandoned copies.

## Configuration reference

| Variable | Purpose |
| --- | --- |
| `STUDIO_PUBLIC_ORIGIN` | Exact HTTPS browser origin |
| `STUDIO_PUBLIC_APP_URL` | Optional browser-facing Studio page URL when hosted at a subpath; same HTTPS origin as `STUDIO_PUBLIC_ORIGIN` |
| `STUDIO_SOURCES_CONFIG` | Worker image, limits and approved source locations |
| `STUDIO_SOURCE_CONNECTIONS` | Saved administrator source-access rules |
| `STUDIO_IDENTITY_CONFIG` | ArcGIS identity settings |
| `STUDIO_GEOPORTAL_DESTINATIONS` | Saved Geoportal connections |
| `STUDIO_DIST` | Public application files only |
| `STUDIO_HOST` | Listener address; native default `127.0.0.1` |
| `PORT` | Listener port; default `5182` |

For a subpath installation, forward the browser-facing Studio path (including
its `api/` routes) to the same Studio backend with that prefix stripped.
The stock UI also loads static resources from `/assets/` and `/branding/`.
Forward cookies unchanged: Studio's `__Host-` cookies require HTTPS, `Path=/`
and no `Domain`. Use separate hostnames for separate Studio installations.
Session state is in memory; a restart requires signing in
again. A Geoportal publisher session cannot authorize Studio connection setup.

The Compose example uses `/state` for private settings and receipts.
It activates image application files from `/app/dist` into the separate persistent
`studio-assets` volume and serves only `/assets/live`, never `/state` or release history.
`STUDIO_HTTP_PORT` controls its host port; the container listens on port 5182.

Shared Azure/S3 runtime access and automatic updates require separate deployment configuration.
Do not enable them merely to complete initial setup.
Browser sessions are not unattended cloud credentials.

## Cloud storage connections

Users choose Blob or S3, paste an unsigned container/folder URL or
`s3://bucket/prefix`, then select **Connect**. The source name is optional.
No tenant/client fields, cloud discovery, browser CORS setup or additional sign-in
are required. The server lists and reads with its configured credentials.

Studio first tries anonymous access, so public containers and buckets work with no
setup. For private storage users supply the storage's own read key in the UI
(cloud-storage-connection style): an Azure SAS token with read+list or an account
key, or an S3 access key ID and secret. Prefer a container-scoped, read-only,
expiring SAS or a read-only IAM user limited to the bucket/prefix.

Keys are stored per user and container/bucket in `.studio-storage-keys.json`
(AES-256-GCM) with its key file `.studio-storage-keys.key` (mode 600) in the server
working directory (`/state` in Docker), or `STUDIO_STORAGE_KEYS` to relocate them.
Both live in the same volume, so this prevents casual disclosure of the JSON file,
not host compromise; back up and protect the volume accordingly. Remove a saved key
with `POST /api/sources/forget-key` (`{kind, location}`) or by deleting the files.

Runtime identities are opt-in: `STUDIO_AZURE_MANAGED_IDENTITY=true` adds the managed
identity (probe bounded to about 8 seconds), and `STUDIO_AWS_RUNTIME_CREDENTIALS=true`
or a root `profile` adds AWS runtime credentials. Configure `STUDIO_SOURCES_CONFIG`
once with the extraction image. The runtime must have network access. Studio never
changes roles, networking or account policies automatically.

The path-first API requires a Studio session and CSRF token. Requests cannot supply
profiles, targets or identities; a storage key is accepted only on the list request
and is validated against that path before being saved.
Assign read access only to intended containers/buckets or prefixes. This flow
does not require a separate Geoportal publishing session or per-user source-root
registration. NAS paths still use the separate approved-folder flow.

The worker's bounded, version-checked reads and temporary-file cleanup remain in
effect. Saved workspaces contain locations, inventory and metadata, not runtime
credentials. Older personal-Blob settings remain readable for compatibility but
are no longer used for authentication. Refresh checks server access after reload.
Exported private asset URLs still require authorization in the consuming app;
reading metadata does not make imagery public or transfer Studio authentication.

### Large cloud folders

Interactive S3 and server-connected Azure Blob browsing shows the storage
hierarchy, not recursive batches. Connecting lists only the source's immediate
folders and objects. Opening a folder loads only its immediate children, using
S3 `Delimiter: "/"` / `CommonPrefixes` or Azure `listBlobsByHierarchy`.
Folder markers are not imagery; unsupported objects remain visible but disabled.
Empty folders and folders containing no supported imagery still appear.

Each cloud folder has a Calcite checkbox separate from its expansion control.
Checking it discovers all pages and subfolders sequentially and selects eligible
imagery only after the whole scan succeeds. It does not extract or publish.
Unchecking removes that subtree's selection; partial selection is indicated.
Unrelated selections and drafts are retained. Cancellation or failure preserves
the previous selection and retains successfully loaded listings for retry.
The scan stops at the existing 50,000-entry browser limit or after five minutes
(an in-flight storage request finishes before cancellation). A selection over
the 500-item collection limit is shown in full, not silently truncated, and
extraction remains disabled until the selection fits.

Completed actions use green success notices. Loading/informational notices
remain informational, while partial extraction and failures remain warnings;
creating some drafts does not make a batch with unreadable files a success.

In Imagery, **Filename timestamps use UTC** is an opt-in setting for the selected
source, retained by **Save workspace**. Use it for known UTC timestamps without
a timezone suffix (for example `2026-03-05T04:33:31.830475_name.jpg`). Without
that setting, timezone-free filename timestamps remain review evidence rather
than acquisition times. Native embedded acquisition metadata takes precedence;
filename-derived times are explicitly identified for review. The setting does
not make unreadable image bytes valid and does not create missing footprints.

Studio reads a date or timestamp from the file name (never the folder path) of
photos, rasters, video and point clouds. It recognizes:

- Year-first dates and times: `2026-03-05`, `2026_3_5`, `20260305`,
  `20260305_043331`, `2026-03-05T04:33:31.830Z`, `PXL_20260305_043331123`,
  `Screenshot 2026-03-05 at 04.33.31`, `2026-03-05T04:33`.
- Day/month-first numbers when only one order is a real date: `15-01-2026`,
  `15.01.2026`, `15012026`, `flight_15_01_2026_10_30_45`.
- English month names, any case: `15Jan2026`, `Jan 15, 2026`,
  `15th January 2026`, `2026-Jan-15`.
- Year and month only: `2026-06`, `June 2026`. A month is never turned into a day.
- Time zones `Z`, `UTC`, `GMT`, `+02:00`, `-0700`. A timestamp with a zone fills
  the STAC `datetime`; one without stays a review candidate unless the UTC setting
  above is on. A date-only or month-only name never fills `datetime`.

Studio does not guess. `03-05-2026` can be 3 May or 5 March, so Review shows both
readings and a warning and fills nothing. It also leaves unresolved a name with
several different dates, a burst counter such as `-0002` (not a time zone), a
12-hour time with AM/PM, two-digit years (`240115`), week or day-of-year dates
and non-English month names. Check the acquisition time in Review in those cases.

Nothing in a cloud source is selected automatically. Clicking a folder expands
or collapses it without selecting or scanning descendants. Choose imagery
individually, or use **Select loaded imagery** to select eligible files already
discovered in this tab (including collapsed loaded folders). Other branches,
selections and STAC drafts remain intact as folders load. Failed folder reads
show an inline **Retry**, retaining the already loaded tree.

Each request returns up to 500 immediate storage entries. If that level has
more, **Load more** at the bottom of the branch appends to that same branch;
it never replaces the tree or clears selection. There is no total bucket-entry
limit. Loaded metadata is bounded to 50,000 entries per source for browser memory;
save drafts and refresh to release loaded branches if that working-set bound is
reached. The separate 500-item collection limit remains. Preview association is
within a provider response; browsing does not automatically extract or publish.

Only the loaded file inventory is saved with the workspace, not expansion state,
selections, empty folders or continuation tokens. After reload, **Refresh source**
reads the current root and resets its loaded branches while retaining STAC drafts.
Continuations expire after an hour or a Studio restart, are bound to the user,
destination, source configuration and exact folder, and recheck source authorization
on every request. Object listings are not snapshots; use **Refresh source** to
rediscover changes, and extraction still checks each selected object's ETag.

This hierarchical browsing applies to `/api/sources/list`, not the legacy browser-only
Blob connection, device-folder scans, server / NAS scans, native-product discovery
or automatic-ingestion scan budgets.

### Approved S3 service connections

S3 service connections are deployment-managed entries in `STUDIO_SOURCES_CONFIG`,
not browser-supplied role ARNs. Authorized Studio users see them in **Sources →
S3 → Approved S3 service connections** without a separate Geoportal or AWS login.
Selecting one fills its path; a user can narrow it to a subfolder. Existing
path/key connections remain available for other storage.

Add a root alongside the existing image, limits and roots:

```json
{
  "kind": "s3",
  "label": "Private imagery",
  "location": "s3://example-imagery/approved/",
  "region": "eu-west-1",
  "auth": "workload",
  "roleArn": "arn:aws:iam::123456789012:role/StudioImageryReader",
  "targetId": "configured-destination",
  "users": ["approved-studio-publisher"]
}
```

`auth: "workload"` uses the AWS SDK's server-side credential provider chain.
Alternatively, omit `auth` and set `profile` to an administrator-configured AWS
profile. Profiles can themselves define an assumed role. An optional `roleArn`
explicitly assumes a role using those source credentials; an optional `externalId`
is sent to STS when configured. SDK providers renew temporary credentials while
the underlying workload identity remains usable. A human SSO profile still needs
human session renewal and is not durable service authentication.

A role ARN is not a credential. The deployed Studio must already have an AWS
trusted source identity and permission to assume the role, and the role's trust
policy must admit that identity. On an Azure VM, an Azure managed identity alone
does not authenticate to AWS. Establish an approved cross-cloud workload identity
separately; do not copy Pocket Agent's SSO cache, export its temporary credentials,
or fall back to a permanent key silently. This feature does not configure AWS
trust, IAM policies, token files or cloud resources.

For an approved Azure managed-identity federation, the optional
`server/aws-entra-credentials.mjs` helper can serve as an AWS profile's
`credential_process` once the dedicated Entra application and AWS OIDC role trust
exist. Supply a private JSON configuration with `audience` (`api://` plus the
dedicated application client UUID), `tenantId`, `principalId`, `roleArn` and
`region`. The helper requires a v1 Entra token matching those exact claims and
requests a 15-minute STS session. The AWS SDK consumes its output through a
private process pipe and renews expiring credentials. Never execute it as a
diagnostic that prints credentials, or enable stdout/stderr tracing of tokens.
Keep configuration outside the static directory and mount it read-only.
This helper alone does not grant Entra/IAM privileges or establish live renewal.

Scope IAM permissions to `s3:ListBucket` with the approved prefix and
`s3:GetObject` on that prefix's objects. SSE-KMS objects also need the applicable
KMS permissions and key policy. The backend optionally probes bucket region with
HeadBucket; if that probe is denied, it retains a generic S3 object URL. Verify
prefix listing and actual object reads rather than broadening IAM permissions
just to satisfy the optional region probe.
Writing generated thumbnails back to S3 is a separate, optional operation that
needs narrowly scoped `s3:PutObject`; a read-only role should reject it.

Service-root grants bind a publisher, destination, bucket and prefix. The most
specific matching root is used. Service requests never fall back to the user's
saved key or anonymous access, and client-supplied keys are rejected for that
root. Once a bucket has an approved service root, users, destinations and prefixes
outside its configured grants are rejected rather than trying path-first runtime
or personal-key access to that bucket. Profile, role and external-ID settings are not returned by connection
discovery. Credentials remain in the backend; the extraction worker receives
only bounded, version-checked staged bytes.

Private publication rewrites service-backed objects to protected links, including
thumbnails. Signed references retain the service-backed requirement, and every
asset read rechecks the publisher's configured root in addition to the viewer's
Portal authorization. Removing the root/user grant blocks existing service links
instead of falling back to another credential. Viewer sign-out does not remove
the backend's workload identity.

Validate listing, extraction, preview and original/range reads with one small
private dataset. Also check unrelated users/destinations/prefixes, expired source
credentials and removed grants. Local tests use synthetic AWS responses; they
do not establish live AWS trust or S3 acceptance. Deployments and cloud trust
changes require separate approval.

## Native or package installation

Verify the package checksum against a trusted copy.
Extract into a new private directory, never over an existing installation.

```sh
node scripts/package.mjs --verify
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
```

On macOS or Linux:

```sh
STUDIO_PUBLIC_ORIGIN=https://studio.example.org \
STUDIO_SOURCES_CONFIG=config/sources.local.json npm start
```

On Windows PowerShell:

```powershell
$env:STUDIO_PUBLIC_ORIGIN = "https://studio.example.org"
$env:STUDIO_SOURCES_CONFIG = "config/sources.local.json"
npm start
```

Prepare `sources.local.json` and build the worker before enabling extraction.
For a source checkout, run `npm ci` and `npm run build:check` first.
Then set `STUDIO_DIST=.validation-dist` before `npm start`.

Run from the same working directory each time.
Use a service manager for production.
Protect private state with filesystem permissions; on Windows, use a restricted ACL.
Keep all settings outside the public directory.

### Local HTTPS setup

Use two ports: one for the browser and one for the HTTP backend. For example,
from a built source checkout, keep your normal private configuration and start
Studio with:

```sh
STUDIO_DIST=.validation-dist STUDIO_HOST=127.0.0.1 PORT=5182 \
  STUDIO_PUBLIC_ORIGIN=https://127.0.0.1:8443 npm start
```

In a **native nginx** proxy on the same machine, the corresponding `server`
block is below. Supply a certificate trusted by your browser with `127.0.0.1` as
an IP subject alternative name. Keep the key outside the repository and public
directory. This example is for a root-path installation.

```nginx
server {
    listen 127.0.0.1:8443 ssl;
    server_name 127.0.0.1;
    ssl_certificate     /private/path/studio-cert.pem;
    ssl_certificate_key /private/path/studio-key.pem;
    location / {
        proxy_set_header Host $http_host;
        proxy_pass http://127.0.0.1:5182;
    }
}
```

Keep the browser's `Origin` header and cookies unchanged. Check the proxy with
`curl --fail https://127.0.0.1:8443/api/studio/session` **without** `-k`.
Expect `publicOrigin` to be `https://127.0.0.1:8443` and `callbackUrl` to be
`https://127.0.0.1:8443/api/studio/oauth-callback`. Then open
`https://127.0.0.1:8443/` in your browser and use the setup code for this
installation. If the certificate is not trusted or the connection fails, fix
the HTTPS listener before entering a code. Do not use the test runner's temporary
identity file for a persistent installation.

## Upgrades and rollback

1. Finish active imports and extractions. Save browser drafts.
2. Back up private state and keep the current runtime.
3. Build the replacement and test it on a separate loopback port.
4. Retain old public assets and published thumbnails for existing links.
5. Switch only Studio. Verify HTTPS, sign-in state, assets and source reads.

Docker startup stages the entire image public tree into `studio-assets`, retaining
old JS, CSS, lazy chunks, fonts and other companion files. It verifies bytes before
atomically activating the matching `index.html`, then starts the server. Keep the
same Compose project name and `studio-assets` volume across image replacements
and rollbacks; back up this volume alongside private state. Do not use
`docker compose down -v`. There is no automatic pruning: retained files may still
be referenced by open tabs. Release manifests and previous HTML stay under
`/assets/history`, outside the public root.

A reused non-HTML path with different bytes stops activation and server startup;
the previous HTML and asset bytes remain intact. Rebuild changed assets with
unique versioned paths rather than deleting retained files or forcing an overwrite.
Identical files are safely reused. After interrupted staging, inspect the saved
history and public tree before removing a stale `/assets/history/activation.lock`;
never remove a lock while another instance is activating.

When adopting this mechanism from an older image without `studio-assets`, first
retain that image's complete `/app/dist` tree in the new volume's `/live` directory
using an offline, reviewed copy while Studio is stopped. Keep it separate from
private state and preserve all relative paths. Then start the replacement with
the updated Compose file. Otherwise the first activation cannot recover chunks
that existed only inside the discarded container. Verify new HTML plus an old
lazy-chunk URL before removing the retained runtime. No deployment is performed
by source validation.

A clean installation uses new state.
It does not delete original imagery or external Geoportal records.
Reconfigure sign-in and connections afterward.

To roll back, stop the replacement and restart the retained runtime with its matching state.
Review new work before switching state. Never merge identity files.
Do not delete old deployments until user acceptance is complete.

## Troubleshooting

Remote source registrations (S3, Azure Blob, Server/NAS and static STAC catalogs)
are saved on the
Studio server for the verified account and are available across devices.
Registration stores only the name, location and asset mapping, never credentials,
inventory or drafts. A new device must refresh the source to verify storage
access and load its current files; for a STAC catalog it chooses **Use source**,
then **Read catalog again**, to load the catalog's items into review.
Deleting a registered source removes it from
the account, not from storage, the catalog or Geoportal.

Sources saved by an older release are registered automatically when the original
browser opens Studio signed in, including STAC catalogs that were previously
browser-only. No extra confirmation is required. Already
account-bound sources are never reassigned to a different account. Device file
handles, loaded inventories and STAC drafts remain
browser-local. Use **Refresh registered sources** to pick up changes made on
another device; this does not delete local drafts.

S3 key fields disable spelling corrections and automatic capitalization; key
values remain case-sensitive and are never automatically case-corrected.
Storage rejections include an allowlisted provider code when available (for
example `SignatureDoesNotMatch` or `AccessDenied`), without exposing keys or
provider error bodies. A passing desktop/phone fixture does not validate a
physical phone keyboard or establish the cause of a real credential rejection.

Import review errors are displayed in the page-level notice. A 409 review
response does not publish or overwrite records. Read its specific message before
changing collection/item IDs or checking an existing import receipt.

| Message or symptom | Action |
| --- | --- |
| Backend setup required | Configure `STUDIO_SOURCES_CONFIG` and restart Studio |
| No approved folders | Add deployment-approved `folders`, then restart |
| Folder unavailable | Check runtime path, mount and read permissions |
| Worker unavailable | Check Docker access and the configured local image |
| Source account denied | Review the exact Geoportal username and destination rule |
| Import needs a configured Geoportal | Use **Choose publishing destination** to select a configured connection; administrators can add missing connections. Source access settings do not approve publishing destinations. Offline exports remain available. |
| Image links fail | Verify the asset host separately; mounting does not publish files |
| Setup code expired | Rotate the code before completing setup |
| Windows path rejected | Use an absolute drive/UNC path; Docker needs its container path |

macOS and Linux/Docker have been exercised.
Windows drive/UNC contracts are tested, but native Windows acceptance is still required.
