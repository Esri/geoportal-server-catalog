# Installation

Use the [README quick start](README.md#recommended-deployment-docker) for Docker.
This page covers configuration, native installation and recovery.

## Requirements

| Deployment | Requirements |
| --- | --- |
| Docker | Linux containers, Compose, HTTPS reverse proxy |
| Native | Node.js 24, npm, HTTPS reverse proxy; JDK 21 and the H2 jar for [encrypted storage](#encrypted-storage-h2) |
| Windows | Docker Desktop with Linux containers (recommended), or native Node.js 24 with JDK 21; see [Windows](#windows) |
| Extraction | Docker access and the locally built Linux worker image |
| Sign-in | ArcGIS Online organization or Enterprise Portal; public OAuth client ID |

Studio's ArcGIS session does not grant storage or Geoportal access.
Use one Studio instance per writable state directory.

## Encrypted storage (H2)

Studio keeps what it must remember on the server in an embedded H2 database
that is encrypted at rest: Geoportal connections, cloud-storage and
automatic-source credentials, the sign-in settings (including who administers
Studio and who may publish), registered sources with their owners, import
receipts, account workspace copies and the results of background work.
The Docker image turns it on by default. A native install turns it on with
`STUDIO_H2_DIRECTORY` and `STUDIO_H2_JAR`; without them Studio keeps its
earlier private files and logs `Encrypted storage: off`.

### How it is protected

- Each value is sealed with AES-256-GCM before it reaches H2 and is bound to
  its place in the database, so a row copied somewhere else does not open.
  The database file is encrypted as well (`CIPHER=AES`).
- Studio talks to H2 through an embedded helper process: there is no TCP
  service, H2 console or JDBC URL, and no database password to manage.
- The key is not in the database. Studio looks for it in this order:
  1. `STUDIO_VAULT_KEY`: at least 32 random bytes as hex or base64.
  2. `STUDIO_VAULT_KEY_FILE`: the absolute path of a small file holding the key.
  3. Azure Key Vault through the VM's managed identity, which needs the
     secret's *get* permission: `STUDIO_VAULT_KEY_VAULT_URL=https://<name>.vault.azure.net`,
     optionally `STUDIO_VAULT_KEY_SECRET` (default `studio-vault-key`) and
     `STUDIO_VAULT_KEY_CLIENT_ID` for a user-assigned identity.
  4. Otherwise Studio generates `.studio-vault.key` next to the H2 directory
     (`/state/.studio-vault.key` in Docker) and warns at startup. A stolen
     database file stays unreadable, but a copy of the whole state volume
     carries both, so use 1-3 for a real deployment.
- `STUDIO_VAULT_REQUIRED=1` refuses to start without encrypted storage or with
  a generated key, so a mistake cannot quietly lower the protection.
- This protects data at rest. It does not hide anything from someone who can
  read the running server's memory or environment, and it cannot tell that an
  older copy of a row has been put back, so protect backups too.

Generate a key once and keep it with your secrets, apart from the data and its
backups:

```sh
node scripts/studio-vault.mjs generate-key --file /secure/path/studio-vault.key
```

Without `--file` the key is printed once instead. The file is created with mode
`0600` and an existing file is never overwritten. Studio does not check who can read a
key file you provide, so keep it readable only by the account that runs Studio. Back
the key up: the data cannot be read without it and there is no recovery. Do not change
the key of an existing database; there is no key-rotation command.

### Docker

The default image contains JDK 21 and checksum-pinned H2 2.4.240 and sets
`STUDIO_H2_DIRECTORY=/state/h2` on the persistent `studio-state` volume (never
`/assets`), so encryption needs no Compose changes. To keep the key off that
volume, mount it as a Compose secret from a local override file and add the file
**after** `compose.example.yaml` with `-f`:

```yaml
services:
  studio:
    environment:
      STUDIO_VAULT_KEY_FILE: /run/secrets/studio_vault_key
    secrets:
      - studio_vault_key
secrets:
  studio_vault_key:
    file: /secure/path/studio-vault.key
```

Keep `/state` a Docker **named volume**, as the example does. Studio refuses an
H2 directory that is not private to its user, and a Windows folder bind-mounted
there typically appears to Linux as mode `0777`.

If you used the earlier `compose.workspace.yaml` override (`target: workspace-h2`,
`STUDIO_H2_DIRECTORY: /state/workspace-h2`), it keeps working: Studio creates the
encrypted database beside the old `workspace.*` files, moves the saved workspaces
into it and removes the old file. Keep that override's `STUDIO_H2_DIRECTORY`
afterwards. Removing it would point Studio at the empty `/state/h2` and your
saved data would look gone, although it would still be in `/state/workspace-h2`.

### Native install

Install a trusted JDK 21 (a JRE is not enough: Studio's helper uses the
source-file launcher). Obtain `com.h2database:h2:2.4.240` from Maven Central and
verify the jar's SHA-256
`29b70e427cc1c40cdc376283adbb0cc62853073797bb5fe5761f81fe73d57ce0`.
Set `STUDIO_H2_JAR` to its absolute path and `STUDIO_H2_DIRECTORY` to a
dedicated absolute directory on a **local** persistent disk, outside
`STUDIO_DIST`. Avoid network shares: H2's file locking is not reliable there.
The parent directory must exist. Studio creates the leaf directory with mode
`0700`; an existing directory must be owned by Studio's process user, private,
and hold only Studio's database files. Set `JAVA_HOME` if `java` on the
server's `PATH` is not that JDK, and provide the key (above) before the first
start. No runtime download is performed. On Windows see [Windows](#windows).

### Back up, restore and failures

Stop Studio before backing up or restoring the whole H2 directory, and do not
open it from another process while Studio is serving. Back up the key apart from
the data: neither is useful without the other, and restoring an older copy
brings back its older connections and receipts. A busy or unavailable database
returns an error rather than saving somewhere less protected. A wrong key, a
damaged database or an unusable directory stops Studio at startup with the reason.

Do not unset `STUDIO_H2_DIRECTORY` to switch encryption off. Studio would start
in its earlier file mode without the saved data (which stays untouched in H2),
and anything saved meanwhile is not imported when you set it again.

### Upgrading from an earlier release

On the first start with encrypted storage, Studio reads the earlier plaintext
stores (connections, storage keys, automatic-source credentials, MCP clients,
source access rules, registered sources, import receipts, the imagery-link key
and the old H2 workspace file) into encrypted storage. It reads every row back
and compares it, and only then overwrites the old files with zeros and removes
them. If the start is interrupted during the removal, the next start finishes it,
and a file that cannot be removed is named in the log at every start until you
delete it. A file holding an entry Studio could not read is kept and named in the
log; review it and delete it. The move happens once; the old files are never read
again afterwards.

Overwriting and deleting cannot promise that earlier copies are gone from
journaling, copy-on-write or snapshot storage, and Studio keeps no encrypted
copy of the old files. **Snapshot the state volume before the first start.** That
snapshot is also the way back. If it or earlier backups of the old plaintext
files are shared more widely than the live volume, rotate the credentials in them.

### What stays outside H2

- The automatic-update scheduler's SQLite state (`.studio-automation/`): workflow
  definitions, schedules and item checkpoints. Its credentials are in H2.
- The first-time setup code, its lock and pending first-time setup requests:
  files beside `.studio-identity.json`. That file keeps only the
  identifying fields (ArcGIS URL, client ID, operator); who administers Studio
  and who may publish are sealed in H2, so editing the file grants nothing.
- Geoportal and ArcGIS sign-in sessions, and the credentials of a background
  publish that is running: server memory only, never stored.

### Account workspace copies

**Save** still saves only in the browser. Account Save/Load is a separate,
explicit action: it replaces/loads one reviewed workspace snapshot per verified
Studio Portal, organization and username. It does not publish, migrate browser
data, or change any receipt, source registration, schedule or credential store.
Snapshots contain Workspace v1 metadata (including source inventory/provenance
and existing bounded preview metadata), not source imagery files. Keep tokens,
passwords, signed asset links and secrets out of all metadata and free text.
Limit: 8 MiB per request. There is no history or automatic conflict merge;
the last successful explicit save wins. Without encrypted storage the feature
is off and says so.

### Validation

From a source checkout, run the encrypted-database tests against a real H2 by
pointing them at the jar (add `JAVA_HOME` if `java` is not on the `PATH`):

```sh
STUDIO_TEST_H2_JAR=/absolute/path/to/h2-2.4.240.jar npm test
```

Without the variable those tests are reported as skipped. They create and
remove their own private databases and never use a configured one.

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
Only the operator and administrators can sign in until the operator chooses a
publisher group under **Connections → Publishers**; everyone else is refused with a
message naming the operator. Choose the group before inviting users, and again after
upgrading from a Studio version that let every organization member sign in; see
[Who can sign in](README.md#who-can-sign-in).
The operator can let others add shared Geoportal connections under
**Connections → Administrators**; see [Who can add connections](README.md#who-can-add-connections).
Both settings are part of Studio's identity settings. With encrypted storage they
are sealed in H2 (`.studio-identity.json` keeps only the identifying fields), so
they are backed up and restored with the H2 directory and need its key.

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
| `STUDIO_GEOPORTAL_DESTINATIONS` | Saved Geoportal connections: names, HTTPS addresses and sign-in method; never passwords or tokens. Used only without encrypted storage, where it is a private JSON file; with it, connections are sealed in H2 and an existing file is moved in once |
| `STUDIO_H2_DIRECTORY` | Turns encrypted storage on: absolute, private directory on a local disk (`/state/h2` in the Docker image) |
| `STUDIO_H2_JAR` | Absolute path of the H2 2.4.240 driver (set in the Docker image) |
| `JAVA_HOME` | JDK 21 used for the H2 helper; optional when `java` is on the `PATH` |
| `STUDIO_VAULT_KEY`, `STUDIO_VAULT_KEY_FILE`, `STUDIO_VAULT_KEY_VAULT_URL` | Where the encryption key comes from, in that order; see [How it is protected](#how-it-is-protected). `STUDIO_VAULT_KEY_SECRET` and `STUDIO_VAULT_KEY_CLIENT_ID` refine the Key Vault lookup |
| `STUDIO_VAULT_REQUIRED` | `1` refuses to start without encrypted storage or with a generated key |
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

## Where connection data is kept

With encrypted storage (the Docker default) everything below is sealed in H2 and
the key is held elsewhere; see [Encrypted storage](#encrypted-storage-h2).
Without it Studio keeps the private files named in the last column in its state
directory (`/state` in Docker) and moves them into H2 once when you turn
encryption on.

| Data | What it holds | With encrypted storage | Without it (earlier files) |
| --- | --- | --- | --- |
| Geoportal connections | Name, HTTPS address and sign-in method (an ArcGIS public client ID and portal address for ArcGIS sign-in), and who added each one and when; pending requests are inert text. Passwords, tokens and client secrets are rejected. | Sealed in H2 | `.studio-geoportal-destinations.json`, plus `.authentication.json` and `.requests.json` beside it, mode `0600` |
| Geoportal sign-in | The signed-in publisher's session | Server memory only | Server memory only |
| Cloud-storage read keys | A user's saved SAS token, account key or S3 key, per user and source; write-only through the API | Sealed in H2 | `.studio-storage-keys.json` and `.studio-storage-keys.key` (AES-256-GCM) |
| Automatic-source publisher credential | Written only when someone adds an automatic source: the publisher's ArcGIS refresh token, or for Basic sign-in the username and password | Sealed in H2 | `.studio-automation-credentials.json` and `.key` (`STUDIO_AUTOMATION_CREDENTIALS`) |
| Registered sources and source access rules | Each user's registered remote sources, with their owner, and the administrator's folder grants | Sealed in H2 | `.studio-registered-sources/` and `.studio-source-connections.json` |
| Import receipts | The result of every item in each publish | Sealed in H2, one row per item | `.studio-publish/` |
| Background work | Progress and results of catalog reads and publishes | Sealed in H2 | Server memory only; lost on restart |
| Account workspace copies | Reviewed workspace metadata. Credentials are rejected before saving. | Sealed in H2 | Not available |
| Sign-in settings | ArcGIS URL, client ID, operator, administrators and publisher group | Sealed in H2; the file keeps the identifying fields only | `.studio-identity.json` |
| MCP clients and the imagery-link signing key | Approved clients; the key that signs private image links | Sealed in H2 | `.studio-mcp-clients.json` and `.studio-imagery-links.key` |

Without encrypted storage each encryption key file sits in the same volume as its
ciphertext, so that encryption stops casual disclosure of a copied data file, not
someone who can read the whole volume, a backup of it, or the host. With
encrypted storage, keep the key apart from the data ([How it is
protected](#how-it-is-protected)). In both modes restrict the volume, and remove
an automatic source to delete its stored credential.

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

Keys are stored per user and container/bucket and sealed in encrypted storage
(H2); see [Where connection data is kept](#where-connection-data-is-kept). Without
encrypted storage they are in `.studio-storage-keys.json` (AES-256-GCM) with its key
file `.studio-storage-keys.key` (mode 600) in the server working directory (`/state`
in Docker), or `STUDIO_STORAGE_KEYS` to relocate them. Those two files live in the
same volume, so that mode prevents casual disclosure of the JSON file, not host
compromise; back up and protect the volume accordingly. Remove a saved key
with `POST /api/sources/forget-key` (`{kind, location}`) or, in file mode, by deleting the files.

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

Turn on [encrypted storage](#encrypted-storage-h2) before the first start (the
Docker image already has it). On macOS or Linux, with the parent directories
already created:

```sh
node scripts/studio-vault.mjs generate-key --file /secure/path/studio-vault.key
export JAVA_HOME=/path/to/jdk-21 STUDIO_H2_JAR=/path/to/h2-2.4.240.jar \
  STUDIO_H2_DIRECTORY=/var/lib/studio/h2 STUDIO_VAULT_KEY_FILE=/secure/path/studio-vault.key \
  STUDIO_VAULT_REQUIRED=1
```

Windows PowerShell equivalents are in [Windows](#windows).

Run from the same working directory each time.
Use a service manager for production.
Protect private state with filesystem permissions; on Windows, use a restricted ACL ([Windows](#windows)).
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

## Windows

Studio has been run on macOS and in Linux containers. **It has not been run on
Windows.** Verified: the drive and UNC folder rules (tested through Node's
`path.win32`), how the encrypted-storage helper reads Windows drive and UNC paths
(checked with a Linux JDK) and the LF-only checkout. Not verified: the Windows
shutdown signals, the Docker Desktop mounts, the extraction worker and the permission
steps below. The Windows CI job checks dependency installation, TypeScript and the
production build; it does not exercise the native runtime. Plan a Windows acceptance
run before relying on it.

### Docker Desktop (recommended)

Install Docker Desktop with the WSL2 backend and Linux containers, and run the
commands in this guide from a WSL2 shell: they use `sh` syntax (`\` line
continuations, `cp`, `VAR=value command`) and Linux paths. A Windows folder such as
`C:\Imagery` appears there as `/mnt/c/Imagery`, which is the value to give
`STUDIO_IMAGERY_DIRECTORY` in `studio.env`. Keep `/state` a named volume, as
`compose.example.yaml` does: encrypted storage refuses a directory that is not
private to its user, and a Windows folder bind-mounted into the container typically
looks writable by everyone.

### Native Windows

Install Node.js 24 and a JDK 21, download the H2 jar and compare its hash with the one
in [Native install](#native-install):

```powershell
(Get-FileHash -Algorithm SHA256 C:\Studio\h2-2.4.240.jar).Hash
```

Windows has no file mode bits, so Studio skips its owner and mode checks for the
database directory and a generated key file, and never checks the permissions of a key
file you provide. **You must secure them.** `%LOCALAPPDATA%\Studio` is already limited
to your account, SYSTEM and administrators. For another location, remove the inherited
permissions. This is an example that has not been run here; a folder created directly
under `C:\` typically lets every signed-in user change its files:

```powershell
New-Item -ItemType Directory D:\Studio
icacls D:\Studio /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"
```

Then, in the PowerShell session that starts Studio (or in your service's settings):

```powershell
$state = "$env:LOCALAPPDATA\Studio"
New-Item -ItemType Directory -Force $state | Out-Null
node scripts\studio-vault.mjs generate-key --file "$state\studio-vault.key"
$env:JAVA_HOME = "C:\path\to\jdk-21"
$env:STUDIO_H2_JAR = "C:\Studio\h2-2.4.240.jar"
$env:STUDIO_H2_DIRECTORY = "$state\h2"
$env:STUDIO_VAULT_KEY_FILE = "$state\studio-vault.key"
$env:STUDIO_VAULT_REQUIRED = "1"
$env:STUDIO_PUBLIC_ORIGIN = "https://studio.example.org"
npm start
```

`generate-key` never overwrites an existing file, so repeating it is safe. Back the key
up as described in [How it is protected](#how-it-is-protected). Extraction needs
Docker Desktop running, because Studio starts its Linux worker through the `docker`
command.

Other commands in this guide translate as follows: `VAR=value command` becomes
`$env:VAR = "value"` on its own line, a trailing `\` becomes a backtick, `cp` becomes
`Copy-Item`, and `curl` becomes `curl.exe` (PowerShell's `curl` may be an alias for
`Invoke-WebRequest`).

### Folders and shares

A server folder's `location` is an absolute path on the Windows machine. In JSON,
double every backslash: `"C:\\Imagery"` and `"\\\\nas\\share\\imagery"` for
`\\nas\share\imagery`.

- Write `C:\Imagery` or `\\server\share\folder` exactly, with no trailing backslash,
  `..`, forward slashes or `\\?\` / `\\.\` prefix. A bare share (`\\server\share`)
  is not accepted; choose a folder inside it.
- Letter case does not matter: Studio compares the path with the name Windows reports
  for the folder, ignoring case.
- Use the folder's full name rather than an 8.3 short name such as `PROGRA~1`, and a
  UNC path rather than a mapped drive letter. Studio refuses a path that Windows
  reports under a different name, and refuses junctions and symbolic links.
- Mount shares before starting Studio and make sure the account that runs Studio can
  read them. Mapped drive letters belong to a sign-in session and are not available to
  a service account.

### Stopping Studio

Stop Studio with Ctrl+C or Ctrl+Break in its console, or by closing the console
window; it then closes the encrypted database cleanly. Windows ends the process about
ten seconds after its console closes. If Studio is killed instead (Task Manager,
`Stop-Process -Force`), the database helper still closes the database when Studio
disappears, and the next start recovers: background work that was running is shown as
interrupted.

### Tests and packaging

Run `npm test` in WSL2 or in Docker. The suite relies on POSIX file modes, symbolic
links, `getuid` and signals, so a native Windows run is not supported. Create the
release package (`node scripts/package.mjs`) on macOS, Linux or WSL2 and extract it on
the Windows host into a new private directory. The repository checks out with LF line
endings on every platform (`.gitattributes`), so a Windows clone does not rewrite
fixtures, hashes or the Dockerfile.

## Upgrades and rollback

1. Finish active imports and extractions. Save browser drafts. A background
   catalog read or publish that is still running is lost when Studio restarts and
   shows as interrupted afterwards.
2. Back up private state and keep the current runtime. With encrypted storage, stop
   Studio first, snapshot the state volume or copy the whole H2 directory, and keep
   the key (`STUDIO_VAULT_KEY*`) safe in a separate place.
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
Reconfigure sign-in and connections afterward. Encrypted storage cannot be reopened
with a different key, so a new key means a new, empty H2 directory.

To roll back, stop the replacement and restart the retained runtime with its matching state.
Review new work before switching state. Never merge identity files.
The first start with encrypted storage moves an earlier release's plaintext files
into H2 and removes them ([Upgrading from an earlier release](#upgrading-from-an-earlier-release)),
so going back to that release means restoring the state snapshot taken before that
start; anything saved after it is not in the snapshot.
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
| Item is outside the existing collection extent or time interval | The item is skipped. Correct it, or tick **Widen the collection** in the same approval dialog if the new area and dates are intended; Studio then widens the collection and publishes in one step. See [Publishing to a Geoportal collection](docs/PUBLISHING.md) |
| Image links fail | Verify the asset host separately; mounting does not publish files |
| Setup code expired | Rotate the code before completing setup |
| `Encrypted storage: off` at startup | Set `STUDIO_H2_DIRECTORY` and `STUDIO_H2_JAR` (the Docker image sets both) and restart; see [Encrypted storage](#encrypted-storage-h2) |
| Studio stops with "The vault key does not open the vault database" | Restore the key that created the database. Studio will not replace it, because that would hide the stored data |
| "Another process is using the Studio vault database" | Stop the other Studio, or give each Studio its own state volume |
| "The vault database process could not start" | Check `JAVA_HOME` (JDK 21, not a JRE) and the absolute `STUDIO_H2_JAR` path |
| "`STUDIO_H2_DIRECTORY` is not usable" | Read the reason that follows: the path must be absolute, local, private to Studio's user, outside `STUDIO_DIST`, with an existing parent |
| "Studio is limited to members of its publisher group" | The operator adds the account to the chosen ArcGIS group, or chooses one under **Connections → Publishers** |
| Windows path rejected | Use the full path as Windows reports it, `C:\Imagery` or `\\server\share\folder`, with doubled backslashes in JSON; see [Windows](#windows). Docker needs its container path |

macOS and Linux/Docker have been exercised. Windows has not been run end to end; see
[Windows](#windows) for what is and is not verified.
