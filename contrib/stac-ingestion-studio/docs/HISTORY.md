# Historical implementation and deployment notes

These notes are retained for reference. They describe several superseded deployments.
Do not use their commands as the current installation procedure.
Environment-specific URLs and identifiers have been replaced with examples.
Start with [README](../README.md) and [Installation](../INSTALLATION.md).
The optional Harvester staging workflow described below was removed on 2026-11-05; Studio imports directly.

A local-first browser prototype for easily preparing imagery-backed STAC
collections for import into Geoportal and later discovery/use. Three explicit workflows:
**Sources → Imagery → Create STAC**. The existing metadata review/export
editor is part of workflow 3. This is a separate project, not a modification of
Geoportal or Pocket Agent. See [the workflow plan](../WORKFLOWS.md) for boundaries,
acceptance criteria and the remaining backend phases.

The browser icon and Apple touch icon use the official STAC project's
[180px icon](https://stacspec.org/apple-touch-icon.png), served locally and
unchanged as `public/branding/stac-icon-92400a6d.png`.
SHA-256: `92400a6d550af764edd802d8314eec022a86b1eb9590490c0553d62d4fab7c51`.
The [official site's footer](https://stacspec.org/en/) states
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); attribution is also
available in About this workspace. Studio is independent, not an official STAC
product or an endorsement by the STAC project.

**Header refinement (deployed):** the full official
[STAC-01 logo](https://stacspec.org/public/images-original/STAC-01.png) sits beside
“Ingestion Studio”, rather than repeating STAC in the title next to a tiny icon.
The 2100 x 1500 original has SHA-256
`45e7e2c26785a4c2b4cf699062731a5edb2e1516549ad09ad5c8ec6c95e8b121`.
Only transparent padding was cropped: x=102, y=299, width=1896, height=902.
The result is `public/branding/stac-wordmark-122f086a.png`, SHA-256
`122f086aa8b2606acaf6f4bd2a5ffb8ce4ba7613b019235f4190284c8d16335c`.
Original colors and proportions are retained, with a light backing for dark-mode
contrast. The compact browser icons and application title remain unchanged.
Activated as `2026-11-03T09-42-30-836Z-2d95b906` without restarting Studio or
changing sign-in, Geoportal or Harvester. The candidate passed build/typecheck
and eight desktop/phone checks covering branding, setup and header controls.
Six fresh live desktop/phone checks passed. HTML and 72 retained/current assets,
including the wordmark, matched their release hashes over loopback and Tailscale.
Evidence is in this release's `arcgis-brand-verification.json` and
`test-results/stac-wordmark-live-browser/`.

## ArcGIS-first Studio setup (deployed)

The previous setup-copy release was `2026-11-03T10-05-54-511Z-9bc4b9fb`, without
restarting Studio or changing Geoportal/Harvester. Build/typecheck, 28 desktop/phone
cases, a four-case final layout recheck and six fresh live checks passed.
HTML and 74 retained/current assets matched over loopback and Tailscale.
Evidence: `test-results/setup-clarity-*.log` and the release's
`arcgis-brand-verification.json`. These checks do not establish real provider SSO;
ArcGIS registration and owner setup remain required.

Studio now requires its own ArcGIS sign-in before opening Sources, Imagery or
Create STAC. One ArcGIS Online organization or Enterprise Portal supplies the
identity scheme for this Studio; that provider handles SSO, passwords and MFA.
There is **no local Studio owner password**. This changes the previous
anonymous/offline entry behavior described in the deployment history below.
Export generation remains local and does not require a Geoportal publishing
session, but accessing this Studio requires ArcGIS sign-in.

### Initial configuration (deployed)

**Deployed: verified setup.** The new setup form
removes the operator username. A deployment-code-authorized browser verifies the
chosen ArcGIS provider/client using the existing callback, reviews the returned
account and organization, and explicitly finishes setup. Only then are the
organization and actual username saved; the installer receives a Studio session.
Other active organization members can sign in immediately, while only the
verified installer account manages shared connections. An ArcGIS administrator
role is not inferred or required merely to be the Studio connection manager.

Verification grants neither workflow access nor saved configuration. Failed
verification leaves settings editable. Settings changes require matching
verification, and finishing revalidates the provider account. All setup
verification status/cancel/save actions require the installer cookie and CSRF;
the cross-site callback uses a separate browser-bound Lax OAuth cookie, state
and PKCE. Tokens remain in memory and expire with the installer grant.
Expired/rotated codes, locking, restart or concurrent setup completion prevent
an old attempt from installing settings.

Existing fully bound identity files retain their account and permissions.
Older incomplete installations retain the legacy path until an administrator
explicitly stops Studio and runs `node scripts/studio-identity.mjs reopen-setup`.
That command archives the unbound settings and replaces the setup code; it
refuses fully bound organizations. It does not grant ownership to the next
anonymous visitor. See [INSTALLATION.md](INSTALLATION.md) for the new workflow.
The local Studio was freshly installed from
`stac-ingestion-studio-0.1.0-2026-11-03T14-18-03-068Z-30271cfc`.
The archive is in `.packages/`, with SHA-256
`7262c16e289505e914ffecefce08807e1c8e40e019761418fb76512ed8311f1a`.
Its independent installation and production dependencies are under
`.installations/` with the same package ID. It serves
`https://studio.example.org:8450/` through loopback port 5182;
Tailscale is required. No old identity, destinations, storage, Harvester or
automation settings were migrated. Real ArcGIS setup remains a user acceptance
step; deployment verification did not submit the setup code or sign in.

All 7,559 package files were verified after extraction and after switching.
The fresh runtime passed an isolated probe before replacement. Its HTML,
77 current/retained application assets and two published thumbnails matched
over loopback and Tailscale; private APIs reject anonymous requests.
The setup code is private, unused and available at
`.installations/stac-ingestion-studio-0.1.0-2026-11-03T14-18-03-068Z-30271cfc/.studio-identity.json.setup-code.json`.
Geoportal/Harvester images and start times are unchanged, and the Tailscale
route was not changed.

Six fresh live desktop/phone-emulated browser checks passed for the real entry
screen, protected APIs and official STAC branding. The live entry also confirms
the verified-setup controls and absence of a typed operator field.
Evidence: `test-results/verified-setup-live-browser.log` and
`test-results/verified-setup-live-browser/`. These checks do not establish
physical-phone behavior or real provider sign-in.

The previous installation, including its independent dependencies and incomplete
identity settings, remains intact under
`.installations/stac-ingestion-studio-0.1.0-2026-11-03T13-31-44-441Z-6b8a77d2`.
It is stopped, not reset or migrated. Its saved identity, backend and HTML hashes
were checked before replacement; 55 additional public assets and two published
thumbnails were retained in the new installation without byte conflicts.
Rollback requires explicitly stopping the new Studio and starting that retained
installation with its original environment, not replaying a historical patch command.
Evidence: `test-results/verified-setup-installation.json`,
`test-results/verified-setup-rollback.json`,
`test-results/verified-setup-fresh-{probe,live}.json` and
`test-results/verified-setup-live-runtime.json`.

#### Previous clean installation (superseded)

The clean packaged installation now replaces the request/approval screen with
a deployment-led installer flow; Pocket Agent is not required. Future upgrades
must deploy matching frontend and backend code, not only activate new HTML.

The first clean replacement used
`stac-ingestion-studio-0.1.0-2026-11-03T13-31-44-441Z-6b8a77d2`.
Its archive and checksum are in `.packages/`; its independent installation and
production dependencies are under `.installations/` with that same package ID.
Archive SHA-256:
`88d19c55e509a5f6492212bccdbb4782a77fd41fde6dac67440519fc492ff4f8`.
It initially served the existing HTTPS address without inherited settings.
Its older form subsequently saved an unbound typed operator account; real
sign-in exposed an account mismatch. Those settings are retained only in the
stopped installation, not carried into the new verified-setup deployment.

The package's 7,559 files were verified after extraction, then the fresh runtime
was checked independently before replacement. Existing public files were retained
without byte conflicts: 54 additional old assets and two published thumbnails.
HTML, 76 current/retained application assets and both thumbnails matched their
hashes over loopback and Tailscale. Setup was ready, its code was private and
unused at delivery, and private APIs rejected anonymous requests. Geoportal/Harvester container
images and start times are unchanged; their integrations in this clean Studio
must be configured again. The Tailscale route was not changed.

The private on-disk snapshot is `.rollback/2026-11-03T13-01-49-354Z`; original
assets and state also remain in the project root. This is a file/state recovery
backup, **not an exact or tested old-version rollback release**: the old running
backend predated the source files on disk. Replacement proceeded after that
limitation was explicitly accepted. Do not replay the historical start command
or assume root `dist/` is the new serving directory.
Runtime identity and delivery evidence are in
`test-results/fresh-installation-live.json`, `test-results/clean-install-probe.json`
and `test-results/clean-install-live.json`. Installation/recovery guidance is in
[INSTALLATION.md](INSTALLATION.md).

Build/typecheck and 76 backend checks passed, with two optional native checks
skipped. The final packaging regressions passed all three cases. Ten targeted
desktop/phone fixture checks passed, followed by the final first-connection
recheck. Six live desktop/phone cases passed across the final runs; obsolete
entry-screen assertions were corrected to check the deployment-code screen.
Live browser evidence is in `test-results/clean-install-live-final/` and
`test-results/clean-install-entry-final/`. These checks used no real setup code
or provider sign-in.

#### Initial setup steps

1. Deploy behind HTTPS with `STUDIO_PUBLIC_ORIGIN` set to the browser-facing
   origin and `STUDIO_IDENTITY_CONFIG` pointing to persistent private storage
   **outside `STUDIO_DIST`**. On first start, Studio creates a random setup code
   beside that file, with a 24-hour expiry. Startup logs identify its file path,
   never the code.
2. The deployer privately retrieves the `code` value from
   `{STUDIO_IDENTITY_CONFIG}.setup-code.json` and enters it in **Initial
   configuration**. The code unlocks the setup form for 15 minutes, not the
   imagery workflows. Do not paste the code into chat, URLs or deployment logs.
3. Enter the ArcGIS organization/Portal URL and register a separate **Studio
   browser OAuth app** using authorization code + S256 PKCE. Register
   `{publicOrigin}/api/studio/oauth-callback` and enter its **OAuth client ID**.
   The app can remain private; this handoff does not automatically register it.
4. Confirm the provider and app, select **Verify with ArcGIS**, and sign in.
   Review the returned account and organization, then select **Finish setup**.
   Studio saves that verified identity and opens the workspace. Other active
   organization members may then sign in; the verified setup account (the
   operator) manages shared connections and may name further administrators.
   No typed operator username, local Studio password or
   Geoportal administrator account is needed.

The operator retains the existing `ownerUsername`/`isOwner` data contract, so
configured installations keep their current account and access rules. Saving
installs settings exclusively and makes the deployment code unusable, even if
another browser previously unlocked setup. Review the provider, client and
verified account before saving: recovery from incorrect saved settings requires the
deployment administrator, not an anonymous reset or a new code.

Delegated administrators (2026-12-09). The operator can name up to 100 ArcGIS
usernames and/or one ArcGIS group they belong to under **Connections →
Administrators**. After explicit confirmation Studio saves them as the optional
`administrators` entry (`usernames`, `group`) in `.studio-identity.json`.
`isOwner` keeps its meaning; a new `isAdmin` is true for the operator, a listed
username (case-insensitive) or a member of the listed group. Group membership is
read from the account's own ArcGIS token at sign-in and again on each connection
change, so a removal applies at the person's next change. Administrators add and
edit destinations, run discovery and authentication checks and handle member
requests. The administrator list, folder access and source setup stay
operator-only, and a destination that reports an administrator role still
confers nothing.

Encrypted storage, publisher group and background work (2026-12-11; not yet
deployed). What Studio saves on the server moved into an encrypted H2 database,
with each value also sealed with AES-256-GCM under a key that is never stored in the
database: Geoportal connections, cloud-storage and source keys, automation and MCP
credentials, registered sources, import receipts, account workspace copies,
background-work results and the sign-in settings, including the administrators list
and the publisher group (below). On the first start Studio reads each earlier file into
the database, compares it back, then overwrites and removes it; `.studio-identity.json`
keeps only its non-secret marker fields. See
[Installation](../INSTALLATION.md#encrypted-storage-h2). Sign-in is limited to the
operator, the administrators and the members of one ArcGIS publisher group the
operator chooses. A registered source records the account that added it, so
administrators can list every account's sources (metadata only, never keys) while
publishers see only their own. Reading a large STAC catalog and publishing a batch run
as server-side background work reported under **Log → Background work**, so the page
can be closed; see [Publishing](PUBLISHING.md#large-batches-and-progress). One
approval can also widen a collection's extent to fit the reviewed items instead of
skipping them. Native Windows is documented, with case-insensitive drive and UNC
comparisons and Windows shutdown signals, but its runtime has not been run end to end.

An ArcGIS callback redirect is not proof of Studio authorization. Setup requires
an active account and a valid organization ID returned by ArcGIS, followed by
explicit completion. The previous installation's `operator-diagnostics` patch
identified a mismatch between its typed operator and the actual ArcGIS account.
Its backend/manifest backup and delivery evidence remain in that installation's
`.updates/operator-diagnostics/` directory. New setup avoids that typed-account
dependency; existing bound installations retain their membership checks.
Deployment health is not proof of successful real ArcGIS enrollment.

Normal server startup initializes the code automatically; installation automation
can also call `node scripts/studio-identity.mjs setup`. To replace an expired or
lost code **before settings are saved**, use
`node scripts/studio-identity.mjs rotate-setup-code` with the same
`STUDIO_IDENTITY_CONFIG`. These commands return only a file path and expiry.
Restarts preserve an unexpired code; they do not renew it. Rotation invalidates
existing setup grants, and refuses to change a configured installation.

The setup-code file is created with POSIX mode `0600`; deployment owners must
also enforce private storage/ACLs, particularly on Windows, and exclude it from
public assets, source control and log collection. The protected file can remain
after saving, but its code cannot reconfigure Studio. Persist identity settings
across upgrades; losing that storage is not a supported reset procedure.
Setup grants use a separate Secure HttpOnly SameSite=Strict cookie, a CSRF token,
same-origin POSTs, bounded bodies and rate limits. Reload restores a valid grant;
expiry, explicit **Lock setup**, code rotation and restart revoke it. Codes are
not stored in browser storage or returned by any HTTP API. Provider requests
begin only with deliberate ArcGIS sign-in.

Setup writes use an exclusive filesystem lock and atomic configuration install.
A crash can leave `{STUDIO_IDENTITY_CONFIG}.setup.lock`; only the deployment
administrator should remove a stale lock after confirming no setup writer remains.
Corrupt settings fail closed. Provider migration and operator recovery remain
explicit deployment-admin operations.

Legacy pending `.requests` are left intact for migration; `list` and
`approve REQUEST_ID` remain administrative CLI compatibility commands.
New anonymous `request-setup` submissions are rejected; there is no approval
queue in the new UI. Fresh installations use the verified setup flow above.

Verified-setup validation passed build/typecheck, 10 desktop/phone-emulated
browser cases, 94 combined backend checks with two optional native checks
skipped, and the final 26-case identity suite. All three packaging tests passed.
Evidence is in `test-results/verified-setup-*.log` and
`test-results/verified-setup-browser-complete/`.
Browser fixtures use isolated temporary identity storage, never the live
installation's setup code or operator settings. Real ArcGIS SSO and deployment
acceptance remain separate.

**Deployed UI update:** Geoportal sign-in and signed-in account
status are inside **Connections**, with the active destination shown explicitly.
Studio sign-out remains in the header alongside Connections, Save and About.
The controls share a consistently sized toolbar and an evenly spaced phone row.
Members can manage their Geoportal session without permission to edit shared
settings. Dialog handoffs close the previous dialog first; dismissal returns
focus to Connections and clears unsubmitted passwords without discarding drafts.
Build/typecheck passed. The final 14 desktop/phone-emulated navigation and
identity checks passed, followed by four final header/branding checks, including
320px and 720px layouts and actual button touch-target alignment.
Evidence: `test-results/connections-account-complete.log`,
`test-results/header-alignment-final.log` and their screenshot directories.
OAuth cancellation/restoration and shared source-session checks also passed in
`test-results/connections-account-final.log`; that earlier run's obsolete
empty-install entry assertions were corrected and rechecked in the final run.

Frontend release `2026-11-03T15-23-21-584Z-279010a3` is active at the existing
Studio URL. No server restart was needed: the verified listener, saved identity,
destinations and authentication settings are unchanged. Old public assets and
both published thumbnails were retained. Live HTML and 82 application assets
matched over loopback and Tailscale; Geoportal/Harvester images and start times
are unchanged. The installed package manifest records this frontend update and
verifies 7,616 files; the original distribution archive remains unchanged.
Rollback HTML and asset inventories are in the installation's
`.releases/2026-11-03T15-23-21-584Z-279010a3/`; the previous package manifest and
delivery evidence are in `.updates/connections-header/`.
Six fresh live desktop/phone-emulated entry, gateway and branding checks passed
without provider mocks or credentials. Evidence:
`test-results/connections-header-live.log` and `test-results/connections-header-live/`.

**Prepared update (not deployed): remembered Geoportal usernames.** Basic API
sign-in offers an unchecked **Remember username on this device** option.
Typecheck/build and 12 focused desktop/phone browser checks passed, covering
identity/destination isolation, opt-in, removal, storage errors and existing
account/OAuth behavior. Evidence: `test-results/remember-username-complete.log`
and `test-results/remember-username-complete/`.
Only a successfully verified username is saved, scoped to the Studio provider,
Studio user and exact Geoportal destination. Sign-out retains that preference;
unchecking it removes the saved username immediately. Storage failures are
reported without treating a successful sign-in as failed.

Passwords are not persisted by this feature. The login form supplies username
and current-password autocomplete hints for the browser's password manager;
save prompts and autofill depend on that browser and its settings, and are not
guaranteed by the application. Review the destination before using autofill.
OAuth credentials remain with their provider. Remembered usernames are ordinary
browser site data, not encrypted secrets or an access-control boundary; other
people with access to the same browser profile may inspect them. They are not
included in Studio workspace exports.

**Connections and setup** is separate from **Geoportal sign-in**. The ArcGIS
Studio owner can add a destination, discover its advertised authentication,
configure Basic/native OAuth/ArcGIS OAuth, or repair an existing setup-pending
destination without first signing in to any Geoportal. Existing destination URLs,
source access and Harvester bindings are not editable here. Saving public settings
does not register an app or prove it works; **Switch destination and test sign-in**
opens the real Geoportal sign-in step without publishing. Unsupported sign-in
screens link directly to this setup view rather than presenting an admin-login
dead end. The Studio app registration can be reused for a Geoportal only when its
ArcGIS provider matches and the Geoportal callback is also registered.

Authentication edits are atomically saved in
`.studio-geoportal-destinations.json.authentication.json`, alongside the existing
destination store (the path follows `STUDIO_GEOPORTAL_DESTINATIONS`). Keep both
across deployments. Edits are refused while destination requests/imports or
automatic workflow identity/publication/reconciliation operations are active;
successful edits invalidate that destination's sessions and pending
OAuth flows, but retain drafts and publication receipts. Failed persistence does
not activate an edit. Setup requires fresh Studio owner identity verification,
same-origin POST and the Studio session's CSRF token. Geoportal's own publisher
permissions remain separately enforced.

Studio sessions use Secure HttpOnly SameSite=Strict cookies, expire no later than
the provider credential or 30 minutes, and are reverified on reload. OAuth
state/PKCE and callback binding remain server-side. Sessions/tokens are never
written to disk or browser storage. Application APIs require Studio identity;
already-public published thumbnails remain public for Geoportal consumers.
Geoportal sessions and pending claims are bound to the initiating Studio ArcGIS
identity, preventing another ArcGIS user in the same browser from inheriting them.
Studio logout does not globally log out ArcGIS and retains the in-tab draft.
Previously browser-saved metadata is still device-local, not encrypted by sign-in.
Unattended ingestion keeps its own approved runtime identity; this change neither
enables it nor grants its permissions.

The ArcGIS-first update and official STAC icon were activated as Studio release
`2026-11-03T09-23-44-805Z-c8aaa7ee` at
`https://studio.example.org:8450/` (Tailscale required).
Studio's OAuth registration is not configured yet, so the live entry opens the
one-time ArcGIS setup rather than the imagery workflows. Geoportal, Harvester and their registrations are
unchanged. Existing Azure registration uncertainty remains unresolved; do not
create a duplicate or reuse Pocket Agent's client to work around it. Real
phone/Tailscale SSO and effective role controls still need acceptance after
registration, setup approval and actual provider sign-in.

The initial ArcGIS-first delivery verification matched HTML SHA-256
`f8c60d7e3d6dda8ab0a3a511ae979d56eddbf53b2a952d34a104187952b18ac9`
and 69 current/retained script, stylesheet, font, WASM and icon assets over both
loopback and Tailscale. The branded candidate passed build/typecheck, 12 focused
desktop/phone cases and seven release/static checks. Six fresh live browser
checks passed without provider mocks; screenshots wait for Calcite and fonts
before capture. These verify the entry/setup screen and protected APIs, not
organizational SSO. Only Studio was restarted, with its existing source and
Harvester configuration; automatic ingestion remains disabled. Receiver image
digests and start times matched their pre-deployment baseline.
Evidence: `.releases/2026-11-03T09-23-44-805Z-c8aaa7ee/arcgis-brand-verification.json`,
`test-results/stac-brand-final-browser.log`,
`test-results/stac-brand-release-tests.log` and
`test-results/stac-arcgis-live-ready-browser/`.

Candidate validation: `npm run build:check` passed, including TypeScript.
The identity/Geoportal backend suite passed 76 tests with two opt-in native skips;
the automation suite passed all 11 tests. The focused Chromium desktop/phone
suite passed all 24 cases, including actual unauthenticated API rejection,
first-run approval guidance, owner/member separation, pending connection repair,
save errors, session/draft preservation, source removal and portable catalog ZIPs.
Another 12 desktop/phone regressions passed for provider-tab authentication,
denied roles, cancellation/Escape/focus, blocked popups and confirmed batch import.
Provider sign-in and UI configuration writes use synthetic fixtures; these are
not evidence of live ArcGIS SSO or a real Geoportal publication. Rendered setup,
method menus and repair feedback were inspected on desktop and phone emulation.
Evidence: `test-results/studio-arcgis-build.log`,
`test-results/studio-arcgis-backend-complete.log`,
`test-results/studio-arcgis-automation.log`,
`test-results/studio-arcgis-browser.log`,
`test-results/studio-arcgis-regression-browser.log` and their browser screenshot
directories.

**Reusable workflow skill:** [Adaptive imagery and STAC workflows](.github/skills/imagery-stac-workflows/SKILL.md)
captures source access, native extraction, portable metadata, verified handoff,
automation and deployment lessons. Its evolution process uses new project
evidence and regressions to propose reviewed revisions, without silently
expanding permissions or support claims. This is a project-local skill;
shared Pocket Agent catalog registration is separate.

**Deployed source extraction:**
a project-local Docker worker reads raster, photo, video and point-cloud metadata.
Device uploads require explicit consent; Azure, S3 and server/NAS sources require
approved roots and independently configured runtime access. Geoportal sign-in
authorizes this local test workflow, but never publishes implicitly.
See [Server extraction](#server-extraction). Installing connectors is not evidence
of live cloud access. The local demo enables consented device uploads and the
existing `public/aerial-test-v1` server folder for Local Geoportal user `admin`,
with a 512 MiB per-file limit. S3 and Azure adapters are implemented but have no
live approved roots or verified runtime access in this deployment.

**Deployed private demo:** automatic imagery loading and the simplified,
information-icon interface are live. The read-only Blob backend is deployed but
disabled until its separate Azure runtime configuration is supplied. The immutable
v1 PDF still describes the previous manual-registration workflow.

**Single-screen STAC is deployed:** Create STAC is now a single metadata
review/download screen, without the nested Add items / Review / Export wizard.
Sample data, manual entry and local imports live in a collapsed **Other ways to
add items** section.

**Deployed native collection export:** separate Collection JSON and Items
JSON downloads address Geoportal's Import Collection contract. See the handoff
below; importing a Collection JSON file alone
does not ingest imagery items.

**Dynamic whole-batch import is deployed:** Create STAC offers **Import entire collection**.
The deployed destination-aware update added approved Local/Azure selection and
completion of matching empty collections.
Sign-in, batch review and a separate publication confirmation are required.
Downloads worked without sign-in in the previous release,
`2026-11-02T22-56-20-746Z-45f464e3`. The ArcGIS-first release above now requires
Studio sign-in; Local remains the default destination for new testing workspaces.

**Source deletion is deployed:** use **Sources > Your sources > Delete source**,
confirm removal of the source and its linked Studio drafts, then **Save**.
Re-add the source for fresh extraction. Original files, other sources and published
Geoportal records remain untouched; new imports still need non-conflicting item IDs.
That source-deletion release was activated without restarting Studio or clearing
sign-in. Current/retained application resource hashes match through loopback and
Tailscale; delivery evidence is under
`.releases/2026-11-02T13-39-15-965Z-471e9b7f/`.
Fresh desktop and phone-emulated browser checks verified the live source-card
button, confirmation and saved deletion using isolated synthetic workspaces;
all non-GET API requests were blocked and none were attempted.

**Portable exports are deployed:** exports no longer require or
embed the selected Geoportal destination. The URL field now belongs only to the
optional import panel.

**Local Harvester integration is deployed:** a separate local Harvester 4.0.0
service is running. Complete catalog ZIP export and the run-once
staging/publication workflow are active in Studio for Local Geoportal. Native
staging and its handoff to a synthetic publishing destination passed; a real
Geoportal import still requires private sign-in and confirmation in Studio. See
[Local Harvester](#local-harvester) for the boundary and verification status.

The source-extraction release passed native extraction on nine fixture files,
21 extension-schema checks, the final build and focused desktop/phone regressions.
Fresh credential-free desktop/phone checks passed against the deployed Tailscale
URL. Current and retained JS/CSS/font/WASM assets were compared with release
hashes through loopback and Tailscale; source operations reject unauthenticated
access. Evidence and the worker image digest are retained under
`.releases/2026-11-02T12-45-09-205Z-de06dd60/`.
Only Studio was restarted; Geoportal, Harvester and existing records were unchanged.
Save any unsaved workspace before refreshing, then sign in through the shared
Geoportal account button in the header.
For a fresh test, select the approved server folder or consent to device uploads,
generate and review metadata, use new collection and globally unique item IDs,
then choose **Import entire collection**. No real reimport was performed during
deployment. Rumicucho still needs a reviewed acquisition time: its TIFF did not
provide a trustworthy timezone-aware capture timestamp. Geoportal's independent
search-date projection mismatch remains visible rather than being treated as
successful verification. Local imagery delivery checks are described below.

### Local imagery delivery and metadata display

Studio's static media handler permits credential-free cross-origin reads only
from the origins of its configured Geoportal destinations. It supports single
byte ranges (206/416), HEAD, bounded Range/If-Range preflight and TIFF MIME types.
It exposes range/length headers so Geoportal's ImageryTileLayer can read local
TIFF bytes directly instead of falling back to Geoportal's missing `proxy.jsp`.
Optional raster `.aux.xml` reads receive the same scoped CORS headers, including
an honest 404 when no sidecar exists. API responses and application HTML do not
receive these CORS permissions.
This fix is deployed in `2026-11-02T13-12-56-185Z-26013b94`: loopback and
Tailscale returned exact 206 TIFF bytes, approved preflight responses and matching
current/retained application asset hashes. No Geoportal or imagery records were
changed. Refresh Geoportal before retrying the existing map link; no reimport
is needed for the CORS fix. Blob Storage access/CORS remains a separate future step.

The opt-in real-file renderer check is
`STUDIO_TEST_RASTER=1 node --test tests/imagery-browser.test.mjs`.
It uses ArcGIS 4.34, explicit Web Mercator LODs, cross-origin range reads and a
nonblank imagery screenshot, not merely `layer.load()`. Optional
`STUDIO_TEST_ASSET_URL` and `STUDIO_TEST_ORIGIN` exercise the deployed TIFF from
Geoportal's origin in a fresh credential-free browser, without modifying
Geoportal's pages or records. This is a renderer/network check, not an automated
click through Geoportal's Catalog, and not proof that every TIFF can render.
Both isolated and live-origin Rumicucho rendering checks passed, as did eight
focused desktop/phone review checks and two fresh deployed UI checks. The live
renderer screenshot contains 25,029 distinct colored pixels at the imagery
footprint, rather than a blank canvas or one magnified source pixel. Evidence
is retained under `.releases/2026-11-02T13-12-56-185Z-26013b94/`.

Publication imports the reviewed draft, not a fresh extraction. Review now warns
when items contain no raster/camera/video/point-cloud technical fields. Saved
core-only drafts must be regenerated from their source files to acquire those
fields; changing their collection or item IDs does not enrich them.
The locally inspected `rumicucho` record had an empty extension list and only
core properties. Geoportal's Catalog `N/A` fields correspond to owner, keywords
and access display, not raster bands or projection. These administrative values
must not be invented from image metadata. The Catalog date is `sys_modified_dt`.
Its HTML action returned 501 `"Empty item XML."`, and XML returned an empty body:
a STAC JSON record is not an ISO/XML metadata document.

### Shared sign-in and ISO companions (deployed 2026-11-02)

One shared **Geoportal connection** owns destination selection,
sign-in and sign-out. Sources uses that same destination/session for approved
storage and extraction; Create STAC still requires separate publication review
and confirmation, not a second login. Expiry clears both views. Offline exports
remain independent of sign-in.

Complete catalog ZIPs include an ISO 19139 XML companion beside each item, linked
with `rel=describedby`. The companion maps reviewed identifiers, title, abstract,
geographic/temporal extent, CRS, keywords and assets. Full technical properties,
asset metadata and extraction limitations are retained in supplemental information.
Missing contacts, citation/metadata dates and rights are explicitly unknown,
not inferred from filesystem dates or the logged-in user. Generated XML is a
representation of the reviewed STAC, not a claim of new source evidence.

For **new** confirmed imports, Studio derives `sys_xml_clob` and
`sys_metadatatype_s=iso19115` on the server, ignoring any imported values for those
fields. Geoportal's STAC transaction stores them with the item and its ISO
stylesheet can render the HTML view. Successful verification now requires the
stored STAC, matching XML, rendered HTML and unchanged search fields. Geoportal
configurations that cannot serve the companion remain unverified, without retrying
writes. Existing JSON-only records are not automatically repaired. Regenerate
core-only drafts from imagery and use non-conflicting IDs for a fresh test.

Reference review:
[SDM acs_stac](https://github.com/EsriPS/SDM/tree/main/scripts/acs_stac) now also
contains `acs2stac_noarcpy.py`; it emits STAC JSON, not ISO XML. Studio uses the
same extraction categories with Rasterio, ExifTool, FFmpeg and PDAL, without
adopting placeholder world bounds, assumed COG labels or automatic overwrites.
[Spatial Asset Management](https://doc.arcgis.com/en/imagery/workflows/resources/using-spatial-asset-management-tools-beta-.htm)
describes the same crawl/extract/catalog workflow but its implementation is an
ArcGIS Pro add-in/geoprocessing toolset. It is a workflow reference, not a new
runtime dependency. No ArcPy dependency was added.

The actual Rumicucho extraction report was used to generate a companion that
passes the OGC ISO 19139 XSD and renders its shape, CRS and band metadata through
Geoportal's unmodified upstream ISO HTML stylesheet. Validation artifacts and the
56 public schema dependencies are under `test-results/iso-validation/`. With
those fixtures present, rerun
`STUDIO_TEST_ISO=1 node --experimental-strip-types --test tests/iso-compatibility.test.mjs`.
This verifies the document and upstream transform, not a live import or repair
of an existing Geoportal record.

### Compact workflows and automatic hosted links (deployed 2026-11-02)

The header account button opens a Calcite sign-in dialog; successful sign-in
closes it and displays the account in the header and beside metadata review.
Escape clears an unsubmitted password and returns focus without discarding drafts.
Create STAC keeps core fields and the two primary actions visible. Technical
fields, extra download formats and import details use expandable Calcite blocks;
validation failures and explicit publication consent remain visible.

Choose **Local / server folder** for folders already hosted by Studio. Their
asset addresses come from the approved server mapping, including encoded
subfolder paths; neither connection nor generated-item review asks for the URL.
An unmapped local folder reports the missing administrator setup instead of
inventing a URL. Device selection still does not host files: an existing hosting
mapping is an advanced option, and extraction uploads remain temporary.

New confirmed publications bind `sys_owner_s`, `studio:publisher` and the ISO
metadata contact (role `publisher`) to the server-verified Geoportal username.
Client-supplied publisher/owner claims are replaced. This identifies the metadata
publisher, not the imagery creator, rights holder or source-data provider.
Previously published records are not rewritten.

Release `2026-11-02T15-21-19-672Z-07f0247d` deploys these changes. Only Studio
was restarted, clearing its in-memory sign-in. Save unsaved work before refreshing,
then use the header account to sign in again.
The final build/typecheck and 52 focused desktop/phone-emulated checks passed,
including dialog focus during typing and after sign-in. Backend/ISO checks passed
44 tests with 3 opt-in skips; native Harvester staging passed against a synthetic
destination. Both fresh deployed browser checks passed with non-GET API requests
blocked and none attempted. All 54 current/retained HTML, JS, CSS, font and WASM
resource hashes matched through loopback and Tailscale, and Rumicucho still
returned scoped CORS headers and 206 TIFF byte ranges. Evidence is retained in
the release's `compact-workflows-verification.json` and
`compact-workflows-validation/`. No real publication, record repair, imagery
changes, Geoportal restart or Harvester restart was performed.

### Generated previews and Geoportal handoff (deployed 2026-11-02)

The native extractor now creates bounded PNG previews (at most 256 pixels per
side, 300 KiB) from raster pixels, photographs and the first decoded video frame.
Raster RGB uses declared color interpretation; other rasters use band-1 grayscale,
with a documented preview-only stretch for non-uint8 values. Nodata is transparent.
Previews are display derivatives, not changed source pixels, footprints or
analytical measurements. Preview PNGs omit embedded source EXIF and text chunks.
Unsupported raster types and raster/photo/video preview failures produce explicit
warnings; point clouds do not receive invented imagery thumbnails.

Generated pixels are visible in metadata review and retained with saved drafts.
Complete catalog ZIPs include the PNG bytes and relative STAC/ISO references;
standalone JSON references the hosted preview, which is not readable until its
publication has been confirmed. Imported external thumbnail links are preserved,
not fetched by Studio. Geoportal's `thumbnail_s` and ISO browse graphic derive
from the reviewed thumbnail asset, never an untrusted top-level thumbnail field.

Extraction stages generated previews privately under `.studio-thumbnails/pending/`,
scoped to the authenticated account and destination. Planning does not expose
pixels. Explicit batch confirmation also authorizes public preview delivery,
using content-hashed immutable URLs under `/thumbnails/`; the receipt records
publication attempts and completed preview links. A preview can remain public
after a partial/uncertain item import. Reconciliation never republishes or removes
it. Preserve `.studio-thumbnails/` when moving/redeploying Studio; do not treat
published previews as temporary files. Removing a Studio source removes its local
drafts, not the retained server preview cache, published previews or Geoportal
records. Private cache cleanup remains an administrator operation.

Geoportal must remain unchanged: the experimental local ownership patch was
withdrawn at the user's request. Studio supplies publisher attribution, ISO
metadata, imagery links and thumbnail presentation through the existing handoff.
Its read-back checks report exact stored-field differences, including owner and
thumbnail fields. The existing Geoportal STAC importer clears ownership, so
publisher attribution alone does not fix its displayed owner (`N/A`).
Existing records are not automatically repaired.

Read-only inspection on 2026-11-02 confirmed that both `satellite-poc` records
(`rumicucho` and `santiago`) retain their generated `thumbnail_s`, STAC thumbnail
asset and `admin` publisher in STAC/ISO, but have null owner fields. The card's
thumbnail and square footprint map are separate Geoportal widgets; a thumbnail
asset does not replace the footprint widget. Studio has not modified that UI.
The receiver container image IDs and start times match the deployment baseline.

### Destination authentication contracts and deployment history

Studio supports destination-driven discovery and explicit authentication settings. Existing
destinations without an `authentication` object retain Basic API sign-in; there
is no silent method guessing, password fallback or credential forwarding to
URLs discovered in remote metadata. Local Basic API access is retained. Read-only
inspection confirmed that the Azure destination advertises the Age-eu-ngbd
Enterprise Portal; its Studio entry is explicitly marked **SSO setup pending**
instead of continuing to collect a password for the wrong method.

| `authentication.method` | Contract |
| --- | --- |
| `basic` | HTTPS Basic authentication verified by Geoportal `/rest/geoportal`; suitable for local/LDAP accounts only when that receiver supports this API method. |
| `arcgis-oauth` | Public-client authorization code + S256 PKCE at the configured ArcGIS organization/Portal; verify `/sharing/rest/community/self`, exchange at Geoportal `/auth/arcgis`, then verify Geoportal identity and publisher/admin roles. |
| `geoportal-oauth` | Public-client authorization code + S256 PKCE at the selected Geoportal `/oauth2/authorize` and `/oauth2/token`, then verify its API identity and roles. |
| `unsupported` | Explicit setup-required state for unintegrated Windows authentication, direct SAML/OIDC or custom proxies; no credentials are collected. |

Example destination configuration (illustrative values, not a registered client):

```json
{
  "id": "organization",
  "label": "Organization Geoportal",
  "target": "https://catalog.example.org/geoportal",
  "authentication": {
    "method": "arcgis-oauth",
    "portalUrl": "https://organization.maps.arcgis.com",
    "clientId": "separate-studio-public-client"
  }
}
```

For `geoportal-oauth`, omit `portalUrl`. Basic/unsupported settings contain only
`method`. Unsupported fields, secret fields and invalid provider URLs fail
validation. In the ArcGIS-first release, the Studio owner selects these
settings in **Connections and setup**, including editing existing sign-in settings.
This replaces the older Geoportal-admin-only add form.

**Discover sign-in method** anonymously reads only the entered application's
`/rest/geoportal`, without redirects or credentials. It requires fresh Studio
owner authority and Origin/CSRF checks. An advertised
ArcGIS provider pre-fills the method and provider URL. Studio reuses a configured
Studio OAuth client only when that exact normalized provider matches an existing
destination or Studio's own ArcGIS registration. Geoportal's advertised client ID is never copied. Multiple conflicting
Studio client IDs for the same provider block reuse. Discovery neither saves nor
registers anything, and changing the input URL clears discovered settings.
A Basic challenge is identified explicitly; absent/ambiguous metadata instead
requires manual setup, not an assumed password method.

For an OAuth connection, register a **separate Studio browser OAuth app per
identity provider**, or reuse Studio's app for that same provider, and add this
extra Studio redirect:
`{publicOrigin}/api/geoportal/oauth-callback`.
This redirect is only needed for Studio's Geoportal OAuth sign-in, not initial
Studio setup or Basic connections. The app can remain private; its client ID is
not a secret. Connections shows the read-only redirect only for OAuth methods.
Reusing a client ID does not verify that the extra redirect is registered.
OAuth destinations share this callback. Server-held state plus destination-specific
browser binding selects the correct destination; the callback accepts no arbitrary
target URL. Thus adding another Geoportal using the same provider does not require
another registration or redirect URI. Use Studio's real HTTPS origin, not phone localhost. Do not copy
Geoportal's own client ID or alter its existing redirect list. If the deployed
provider/receiver cannot accept a separately registered public client or lacks the
documented exchange, that destination remains blocked until its operator approves
a compatible integration. Discovery cannot grant registration privileges at a new
organization. No client-secret, implicit-grant, cookie-scraping or
password-grant workaround is provided.

The browser opens a separate provider tab, with no opener, so the imagery draft
stays in the original tab. ArcGIS-hosted organizational SSO/MFA is handled by that
provider; this does **not** make Studio a generic SAML/OIDC client. Cancel or dismiss
the Studio connection dialog to abandon a pending sign-in. If the provider tab is
closed separately, use **Cancel sign-in** in Studio. Pending sign-ins can resume
after a same-browser reload; save the workspace before reloading if it contains
unsaved edits. Popup-blocked, denied-role, expired-flow and unsupported-method
states are explicit.

State, PKCE verifier and credentials stay in server memory. A five-minute,
destination-scoped Secure HttpOnly SameSite=Lax cookie binds the callback to its
initiating browser; single-use state, exact configured endpoints, no redirects,
bounded responses and no exchange retries protect the handoff. No provider or
receiver access token reaches browser storage or catalog metadata. The callback redirects to a fixed clean
return page; the original tab claims the verified session using its bound request.
Provider errors are sanitized. Deployments must also avoid recording OAuth query
strings in upstream access logs. Pending flows disappear on restart.

The application session remains Secure HttpOnly SameSite=Strict, capped at
30 minutes and at the shorter provider/receiver token lifetime. Refresh tokens and
ID-token claims are not used; the receiver verifies its own bearer credential
instead. ArcGIS identity must match the receiver identity. Reload rechecks the
receiver's current identity and publisher/admin role; transport failures are
errors, not successful or anonymous sessions. Studio sign-out is local, not global
organization sign-out. Unattended ingestion retains its separate approved runtime
identity and is not enabled by interactive login.

These adapters follow the inspected upstream contracts at
[`f43c1c8`](https://github.com/Esri/geoportal-server-catalog/tree/f43c1c8d98d030ab1aaa0793e646d4cdcde1c1d4):
`AuthController.java`, `ArcgisAuthService.java` and `AppUser.js`, plus the
[ArcGIS PKCE flow](https://developers.arcgis.com/documentation/security-and-authentication/user-authentication/flows/authorization-code-with-pkce/).
They do not establish which contract a deployed destination supports. Automated
checks use synthetic providers and receivers, not real organizational SSO/MFA.
Live SSO acceptance still requires approved client/callback configuration and a
real phone sign-in confirming the expected account and controls.

Initial authentication validation: candidate build/typecheck passed; 72 backend/source checks passed,
with three opt-in native checks skipped. Eighteen distinct desktop/phone-emulated
browser cases passed across the initial and final runs, including Basic regression,
OAuth destination configuration, popup blocking, cancellation, reload, denied roles,
keyboard focus and draft preservation. Evidence is in `test-results/auth-*.log`,
`test-results/auth-browser/` and `test-results/auth-final-browser/`. No live
provider sign-in, application registration, publication or deployment was performed
in that initial implementation phase.

The subsequent approved setup verified Portal administrator authority and created
the private Studio app item `defb0466ab6149bb84a47461ff0d2aaf`. The registration
tool failed generically, and no public client ID or saved redirect was verified.
The item was preserved without duplicates; this is a tool/API blocker, not evidence
of insufficient privileges. Its non-secret reconciliation evidence is in
`test-results/studio-oauth-registration-status.json`. Do not reuse the existing
Geoportal/Pocket Agent client or retry registration blindly. Reconcile this same
item before completing the shared-callback registration. Geoportal, Harvester,
existing OAuth clients and automatic-ingestion settings remain unchanged.

The dynamic discovery/shared-callback update was activated as Studio release
`2026-11-02T22-56-20-746Z-45f464e3`. The updated build/typecheck, 68 backend/release
checks (two opt-in Harvester checks skipped) and eight desktop/phone-emulated
configuration/sign-in cases passed. Live HTML and all 58 retained/current
JS/CSS/font/WASM assets match their hashes over loopback and Tailscale. Local
Basic is enabled, Azure SSO is explicitly pending, and automation remains off.
Only Studio was restarted; saved drafts/receipts and previous asset graphs remain
intact, but in-memory sign-ins were cleared. Evidence is in
`test-results/dynamic-auth-*` and this release's `dynamic-auth-verification.json`.
Fresh desktop/phone-emulated checks against the Tailscale URL passed all six
live cases: four destination/shared-account checks in the initial run and two
portable-export checks in the focused rerun. The latter initially pressed Escape
before the dialog finished opening; the test now clicks its accessible Close
button and waits for dismissal. These checks performed no sign-in or publication
writes and do not establish real organizational SSO success.

### Previous deployed destination administration and future-import ownership

The administration policy in this subsection describes the previous November 2
release. The ArcGIS-first release above replaces its Geoportal-admin
requirement with independent ArcGIS Studio ownership; publication ownership
handling below is unchanged.

The header account dialog now provides **Add a Geoportal destination**. An
administrator signed in to a server-configured destination can explicitly trust
and save a named HTTPS application URL for all Studio users. Publisher-only
accounts cannot configure destinations. Newly saved servers cannot confer
configuration authority, even when they report an administrator role.
Saving rechecks the trusted administrator identity, requires Origin/CSRF and
explicit consent, and does not contact the new endpoint or send it credentials.
Sign out before selecting it and signing in separately; metadata drafts and the
existing session are not discarded by saving a destination.

Added destinations are atomically persisted without credentials in
`.studio-geoportal-destinations.json` (override with
`STUDIO_GEOPORTAL_DESTINATIONS`). Preserve this file across redeployments.
The combined list is limited to ten unique destinations. Corrupt or conflicting
saved configuration stops startup rather than silently dropping destinations.
Existing administrator-configured defaults and destinations remain unchanged;
editing/removing them remains an operator configuration operation. A new
destination uses direct publishing, not copied Harvester bindings, automatic
workflows or server-folder permissions. Its origin is included in the existing
media-only CORS policy after the save succeeds. Initial server configuration
is still required to establish trusted administration.

New manually reviewed imports request `assignOwner: true` and explicitly show
the publisher ownership step before confirmation. After a successful item
creation, Studio reads back its complete reviewed metadata and checks that its
owner is either already correct or empty. For a matching, unowned new item it
uses Geoportal's existing
`PUT /rest/metadata/item/{id}/owner/{verifiedUsername}` API, then reads the owner
back. This is a Studio handoff change, not a Geoportal code/configuration change.
It requires the signed-in account's actual API permissions; denial stops the
batch and is reported, not bypassed. Matching owners require no update; other
owners and mismatched records are never knowingly reassigned.

The receipt saves ownership-write intent before the request. Uncertain outcomes
are read-only reconciled, never automatically retried. Older plans/receipts and
automatic workflows do not gain this new write step. Existing Rumicucho and
Santiago records remain untouched. Geoportal provides no cross-client atomic
compare-and-set here: do not concurrently edit ownership of items being imported.
No real ownership write has been executed to validate the live receiver; local
fixtures cannot establish live account permission or end-to-end success.
These changes were activated in the Studio-only release above. Neither Geoportal
nor Harvester was deployed or restarted.

Validation passed: build/typecheck, 75 focused Node checks (3 opt-in checks
skipped), 14 desktop/phone-emulated browser cases, then 4 focused reruns after
making destination-save feedback scroll into view. Evidence is retained in
`test-results/destination-owner-*` and `test-results/destination-source-tests.log`.
Browser checks use synthetic destinations and credentials, not live sign-in.

### Deployed preview-generation evidence

The preview-generation changes were deployed with Studio release
`2026-11-02T18-01-45-901Z-1bc8a562` and an updated extractor image.
Only Studio was restarted; Geoportal and Harvester were not changed or restarted.
Do not reimport conflicting item IDs to repair existing records.

Validation passed: Studio build/typecheck, 75 targeted Node checks (3 other tests
skipped), 3 native preview checks including the actual Rumicucho raster, and 12
distinct desktop/phone-emulated browser cases. Evidence is under
`test-results/thumbnail-*`. Browser/API
fixtures are isolated; a live authenticated import remains unverified. Deployment
does not publish imagery, repair existing records or resolve receiver-cleared owner fields.

#### Previous shared-session delivery

Release `2026-11-02T14-23-39-154Z-3c362333` includes the shared connection and
metadata changes. Only Studio was restarted; its in-memory sign-in was cleared.
Geoportal and Harvester were not restarted; source files and existing published
records were not changed.
The candidate passed 28 focused desktop/phone-emulated checks, ISO schema and
upstream HTML transformation checks, and native Harvester staging into a synthetic
Geoportal fixture. The user subsequently confirmed that the generated XML/HTML
views open and contain metadata. Deployment does not repair old JSON-only records.
Re-extract the original imagery rather than reimporting old minimal JSON.
Both fresh, credential-free deployed desktop/phone-emulated checks passed with
non-GET API requests blocked and none attempted. All 51 current/retained
HTML, JS, CSS, font and WASM resource hashes matched through loopback and
Tailscale. The release directory retains `shared-session-verification.json`
and the validation logs, screenshots and ISO schema/stylesheet evidence.

## Scope

- Calcite 5.2 shell, panels, notices, source menus and controls; responsive desktop/phone layout.
- **Delete source** in **Your sources** confirms the source name and linked draft
  count, then removes that connection, its inventory/file references and all drafts
  generated from it. Other sources, unrelated/manual/imported drafts and unfinished
  connection-form input are preserved. This never deletes imagery, approved server
  roots or published Geoportal records. Use **Save** to persist the deletion across
  reloads, just as with other workspace edits. Cancel/Escape make no changes, and
  deletion is disabled during extraction/publication. Re-adding the source permits
  a fresh extraction; new Geoportal imports still need non-conflicting IDs.
- Choose a device folder/files once; imagery loads automatically. Eligible images
  are selected by default when all fit the remaining draft capacity. Uncheck unwanted
  files, then create STAC directly, without another selection or Register action.
- Read-only Azure Blob listing and version-checked metadata ranges from approved
  containers/folders, using application Entra sign-in and backend managed identity.
  This requires the separate runtime configuration below; no live Blob access is
  implied by installing the code. Without server extraction configured, S3 and
  server/NAS remain **connection plans**; the optional worker path supports all
  four storage types.
- Extract the imagery selection into the editor, retaining provenance. Local reloads
  merge by path, while only the latest local selection retains file access;
  missing references remain visible but cannot be selected. Blob refresh replaces
  its listing and uses ETags. Repeat extraction
  blocks existing drafts and flags changed files.
- Illustrative sample batch (explicitly labeled, non-working example asset URLs).
- Read GeoTIFF headers locally, or import STAC 1.0/1.1 Items and FeatureCollections.
- Review IDs, acquisition time (UTC), data asset URLs, collection ID and coverage;
  download STAC from the same screen. Required-field validation and the review
  acknowledgement gate the download. Any metadata or batch change resets the
  acknowledgement; invalid edits clear the optional JSON preview.
- Export a STAC Collection definition and a separate FeatureCollection of STAC Items.
- Export a complete static STAC ZIP with `catalog.json`, `collection.json` and one
  linked document per item. Relative links remain valid after extracting the
  package into a different directory or hosting it at a different URL.
- Optionally sign in to the selected approved Geoportal destination, review and explicitly
  confirm **Import entire collection**. Studio creates the collection and its
  whole batch of searchable items. Publication itself does not copy files or
  establish raster display. Source extraction is a separate, read-only workflow.
- **Save workspace** retains source definitions, inventories and incomplete metadata
  drafts in this browser's local storage. Saving is explicit, not automatic.
  Original files, handles and application tokens are not saved. Generated small
  PNG previews are saved with drafts and are visible to other users of this browser.
  After reload, reconnect sources for
  new extraction; existing saved drafts remain editable/exportable. Unsaved edits
  may be lost if the browser closes. Shared-device users can access saved metadata.

GeoTIFF coverage supports EPSG:4326, EPSG:3857 and WGS84 UTM zones. Unsupported CRS
requires manually verified bounds. Exported raster coverage is a bounding envelope,
not a valid-data footprint. GeoTIFF acquisition time is deliberately not inferred
from filesystem timestamps. Browser-only GeoTIFF extraction reads headers, not
pixels; the native worker also samples pixels for small display previews without
changing the original file.
No COG compliance claim is made.

## Server extraction

**Administrator folder setup:** Sources and Connections now provide **Storage
setup** for the verified Studio administrator. The deployment allowlists folder
paths and existing HTTPS asset mappings; the administrator assigns destination-
specific Geoportal usernames, checks the folder/worker and saves persistent access
rules. Unconfigured Server/NAS and S3 attempts now report setup requirements
without creating a successful-looking connection plan. Old plans remain readable.
See [portable storage setup](INSTALLATION.md#administrator-storage-setup-macos-linux-windows-and-docker)
for macOS, Linux, Windows, Docker mounts, private state and the source container
deployment example. These source changes do not reconfigure an existing installation.

The approved local-test identity is Studio's existing destination-specific
Geoportal sign-in. Sources provides its own sign-in entry point; no draft or
publication is needed. A publisher/admin session can extract consented device
files. Remote roots additionally name the exact destination ID and authorized
usernames. Geoportal permission does not itself confer cloud or NAS permissions.

Build `extractor/Dockerfile` as `stac-studio-extractor:1`. It installs GDAL,
Rasterio, PDAL, ExifTool and FFmpeg in a dedicated container, without ArcPy or
system-wide host installs. `extractor/environment.yml` constrains the tool
versions. Retain the resulting image digest with release evidence; rebuilding
later can select newer compatible dependency builds.

```sh
docker build -t stac-studio-extractor:1 extractor
STUDIO_GEOPORTAL_CONFIG=config/geoportal.json \
STUDIO_HARVESTER_CONFIG=config/harvester.json \
STUDIO_SOURCES_CONFIG=config/sources.example.json node server.mjs
```

The default example enables device extraction only. Configure approved remote roots in
a separate deployment file; it must not contain credentials. Each root has
`kind` (`azure`, `s3`, `server`), `location`, `targetId`, `users`, and optional
stable HTTPS `assetBase`. An S3 root also requires `region` and an explicit
runtime-owned `profile`. Azure uses the Studio runtime's managed identity.
Server/NAS paths are canonical absolute directories visible to the Studio
host; a network share must already be mounted through an approved process.
The app does not mount shares, create IAM roles, sign the host into AWS, or
reuse/export Pocket Agent credentials.
Alternatively, declare `folders` using `config/sources.folders.example.json` and
manage their user/destination grants in Studio. Legacy `roots` remain deployment-owned.

Discovery is recursive and bounded to 2,000 entries / 500 supported files.
The existing 20-item draft limit remains. A listing is not reported as a
verified content read. During extraction, S3/Azure reads use `If-Match`;
server files use device/inode/size/mtime/ctime version evidence, regular-file
checks and no symlink traversal. Source roots should not be writable by
untrusted local users while being scanned.

The default transfer limit is 512 MiB per file, configurable from 1 KiB to
4 GiB. One extraction runs at a time; each transfer and worker invocation
has a two-minute budget. Whole-file staging can incur cloud read/egress costs.
Device files leave the browser only after the explicit batch upload checkbox.
Each worker receives read-only staged input through Docker copy into a private
temporary volume (not a daemon-host bind path), no credentials or network,
two CPUs, 2 GiB RAM and a 128 MiB temporary filesystem. Temporary files under
`.studio-extraction` are removed on normal success or failure. A server crash
can leave files there: inspect and remove only confirmed abandoned copies.
Temporary Docker containers and volumes are removed explicitly; cleanup failures
are reported. Worker commands share a two-minute budget, with bounded cleanup.
The worker does not host data assets; consumers still need stable authorized
HTTPS access to the original files.

| Category | Formats / engine | Metadata retained when present |
| --- | --- | --- |
| Imagery | TIFF, JP2, IMG / GDAL-Rasterio | CRS/EPSG or WKT2, dimensions, affine transform, source bounds, densified WGS84 envelope; per-band data type, nodata, scale, offset, units, sampling, metric resolution and stored statistics |
| Photos | JPEG, PNG / ExifTool-Pillow | Camera GPS point, explicit timezone-aware capture time, make/model/altitude, dimensions, focal length, EXIF orientation and available direction/gimbal/FOV fields |
| Video | MP4, MOV, M4V, AVI / FFmpeg-ExifTool | Frame dimensions/rate/count when declared, codec, duration, available camera/GPS/time metadata |
| Point clouds | LAS, LAZ, E57 / PDAL | Point count, dimension schema, encoding, native bounds/CRS and transformed geographic envelope when georeferenced |

This is SDM-informed extraction, not a claim of identical output for every
sensor. The reference is
[EsriPS/SDM `acs_stac`](https://github.com/EsriPS/SDM/tree/2758205088a6e381bcc84831d085b7e3b92c191c/scripts/acs_stac),
including its no-ArcPy implementation. Studio does not copy its world-bounds
fallback, credential flow, S3 publication or inferred orientation defaults.
Unknown times, positions, sensing method, rights and providers stay explicit.
Filesystem dates, LAS creation days and timezone-free EXIF times are not
silently treated as acquisition time. Camera points are not area footprints.
No scene/SAFE grouping, trajectory derivation, terrain intersection or full
pixel/point statistics pass is implemented.

File, Projection, Raster, Video and Point Cloud fields declare their versioned
schemas. Additional camera/duration fields use `studio:*` rather than invalid
Video-extension fields. OI-style fields are custom metadata, not a claim of
validated ArcGIS oriented-imagery compatibility. Source conventions and
missing fields are shown in the metadata report. Extension metadata survives
workspace save/reload, portable export, Harvester staging and publication.
Required geographic/time/URL gaps block export until reviewed and supplied.
Independent files needing external sidecars must be made self-contained first;
the isolated worker does not read arbitrary adjacent files.

Photo extraction requires a successful image decode; a `.jpg`/`.png` suffix
alone is not evidence that the staged bytes are an image. The worker passes
the original source basename because its private staging path is normalized to
`source.<suffix>`. A date or timestamp in that basename (the supported forms are
listed in `INSTALLATION.md`; it applies to photos, rasters, video and point clouds)
is retained as `studio:filename_datetime_candidate` with its exact subsecond
digits. Numeric dates whose day/month order cannot be told apart are reported as
two candidates and never selected. If it has
no timezone, it stays a fact/warning for review and does not fill STAC
`datetime` unless the source explicitly configures
`filenameTimezone: "UTC"`; only then may a warned UTC fallback be supplied
when embedded acquisition metadata is absent. The option defaults to
unspecified and is sent only with that source's extraction request. Embedded
time remains authoritative.
No geometry, sensor or native product identity is inferred from the name.
Run `tests/extractor-filename.py` in the extractor image for filename and
decode regressions.

Real-file extraction checks use `tests/extractor-fixtures.py` and the optional
`STUDIO_TEST_EXTRACTOR=1` test in `tests/sources.test.mjs`. Declared extension
instances can be checked against downloaded official schemas with
`tests/extractor-schema.py`. Synthetic S3/Azure tests exercise scoping, pagination
and version checks; they do not prove a real deployment's storage permissions.

## Automatic ingestion (deployed pilot; not enabled)

Studio can run scheduled source scans without changing Geoportal or Harvester.
This is separate from the existing manual batch workflow. New workflows start
paused and require source-level confirmation by their configured owner in
**Sources → Automatic updates**. Closing the browser does not stop approved
server-side work. The code is deployed, but no live automatic source or persistent
publishing credential has been configured. `automationEnabled` remains false.

Set `STUDIO_AUTOMATION_CONFIG` to a reviewed JSON file shaped like
`config/automation.example.json`. It is an example, not ready-to-enable approval:
choose the geographic coverage, starting date, collection metadata/licensing,
source and publishing account deliberately. Each workflow has a dedicated
collection, explicit owner/destination, scan interval, settling period, maximum
new items per run and **environment-variable names** for runtime credentials.
Supply those variables through the deployment's approved secret mechanism;
never put their values in JSON, Git, browser storage or chat. Studio verifies
the runtime account's publishing role and exact identity before enabling and
before each scan. Interactive sessions and Pocket Agent credentials are not
reused. Storage readers still enforce `config/sources.json` roots/users and use
their independently configured runtime access.

Source forms:
- `{"kind":"stac","url":"https://…/search?…","allowedRoots":["https://…/"]}`:
  follows bounded Catalog/Collection graphs and GET/POST next links. Relative
  references become absolute; all assets, provider product fields and extension
  declarations are retained. Data imagery is not fetched. Traversal stays within
  approved HTTPS roots, does not redirect, and sends no Geoportal credentials.
- `{"kind":"server","location":"/approved/imagery","mode":"files"}`:
  recursively discovers independent supported files, including new subfolders.
  `azure` and `s3` use the same modes with their existing approved locations.
- `mode:"products"`: groups scene directories around Sentinel-2 SAFE
  `MTD_MSIL1C.xml`/`MTD_MSIL2A.xml`, Landsat `*_MTL.json/.xml/.txt`, and native
  XML/DIM candidates. Matching Landsat metadata serializations form one scene
  and must agree; switching serialization does not change its discovery key.
  XML filenames alone never establish native support: the staged reader checks
  the vendor schema/profile and rejects unsupported or ambiguous deliveries.
  Bands, quality files, RPC and sidecars remain together, not separate scenes.
  Keep each scene in its own directory. Nested companion metadata stays in the
  scene; overlapping independent products are rejected. Readers require declared
  components, safe paths and trustworthy geospatial/acquisition metadata.
  Archives are not automatically unpacked.

The native readers now cover these **specific profiles**, not all products from
each vendor:

| Family | Native ingestion implemented | Important exclusions |
| --- | --- | --- |
| Sentinel-2 | Compact SAFE L1C/L2A | Historic layouts, archives |
| Landsat 4/5 TM, 7 ETM+, 8/9 OLI/TIRS | Collection 2 L1TP/L1GT/L1GS/L2SP/L2SR; MTL JSON, XML or scalar ODL text; sensor-specific band and QA requirements | MSS, Collection 1, ARD layouts, Level 3, derived indices/brightness temperature/TOA conversion |
| WorldView-2/3 | Native `isd` XML with IMD/TIL; Standard2A/LV2A Standard, single-tile GeoTIFF P/eight-band Multi | Other satellite IDs, IMD-only, SWIR, other levels, pansharpening, tiled mosaics, NITF |
| SPOT 4/5 | DIMAP 1.1 `SPOTSCENE_1A`; documented HRVIR/HRG modes | Other versions/profiles, SPOT 1–3 |
| Pleiades 1A/1B, SPOT 6/7 | DIMAP 2.0 `PRODUCT`, `PHR_SENSOR`/`S6_SENSOR`/`S7_SENSOR`; composite TIFF/JP2, complete regular tile grids | Neo, ortho/projected profiles, mosaics, combined bundles, band-separated layouts |

This is **not universal ArcGIS raster-type support**. There is no custom
normalized-manifest workaround for missing vendor readers.
`extractor/product-compatibility.json` inventories the
[Esri satellite raster-type reference](https://doc.esri.com/en/arcgis-pro/latest/help/data/imagery/satellite-sensor-raster-types.html)'s
49 sensor headings and distinguishes generic STAC metadata preservation from
implemented raw readers. **10 headings have partial native support, covering
19 explicitly named product labels within the profiles above; 39 headings still
have no native adapter.** The `nativeProducts` field lists the covered labels;
every unlisted product is unsupported, even within a partially supported sensor.
SPOT 4 is supported additionally but is not one of those 49 headings. Unknown
packages produce diagnostics rather than fake per-band metadata. ArcGIS
processing templates (pansharpening, orthorectification, calibration) are not
implemented by accepting STAC. Full real vendor-package validation remains
outstanding; public evidence comprises USGS/Sentinel/GDAL/vendor metadata and
small Sentinel/WorldView raster samples, alongside synthetic complete-package
tests. Metadata-derived bounding envelopes for unrectified imagery do not
establish that a map client can position the pixels. RPC is retained, not applied.
No ArcPy dependency.

Two unchanged observations separated by the settling period are required.
Studio performs complete bounded rescans, so it does not skip late-arriving
records merely because their acquisition dates are old. Stable namespaced IDs
and content/version checkpoints prevent repeated publication after restart.
New metadata is checked against the approved collection coverage/interval, then
uses the existing Harvester staging path where configured and existing
Geoportal APIs. A matching dedicated collection may receive additional items;
its reviewed definition is never silently expanded or replaced. Changed
previously submitted products are held for review; missing source files never
delete published records. Invalid/incomplete records are isolated for review.

State is durable in `.studio-automation/state.sqlite` (SQLite WAL), separate
from browser drafts and manual import receipts. Keep this directory and
`.studio-publish/` across redeployments. A single worker owns a state-directory
lock. Pending write intent is saved before calling the publisher; interrupted
or unverified submissions receive read-only reconciliation, never blind write
retries. Receipt checks rotate oldest-first, including after source removal,
and are capped at `maxItemsPerRun` per scan independently of new submissions.
This keeps a growing unverified backlog from monopolizing a scan.
Do not copy the same workflow to a second independent state directory.
Do not delete checkpoints to force retries. Definitions with recorded items
cannot be reassigned to another source/account/collection; use a new reviewed
workflow ID and collection. Pause prevents new submissions after the current
item; it is not cancellation of an already accepted downstream write.

The activity panel shows counts, last scan, missing credentials, failures and
the latest import's Harvester task/process IDs. It does not expose Harvester's
unauthenticated native UI. Existing Geoportal behavior that clears owner fields
or rewrites search dates is reported as unverified, not hidden or patched.

Pilot bounds are explicit: 200 STAC pages, 5 MiB/page, 5,000 records/scan; storage
scans retain the existing 2,000-entry/500-file bounds, and a complete package
must fit the configured extraction byte budget. Exceeding bounds fails the scan
instead of checkpointing an incomplete listing. Use scoped sources for pilots;
unbounded mission-wide backfills need a separate resumable discovery design.
Private/signed STAC asset URLs, antimeridian geometries and unsupported package
types go to review. Acceptance of metadata is not proof a consumer can access
or render every referenced raster.

With the existing extractor image available, the opt-in integration check
generates thirteen representative complete synthetic scene packages in a temporary directory, then
exercises actual staging, native extraction and URL mapping without downloads
or pre-existing sample artifacts:

```sh
STUDIO_TEST_PRODUCTS=1 node --experimental-strip-types --test tests/product-integration.test.mjs
```

For persistent parser fixtures, `tests/generate-product-packages.py` creates
**116 clearly synthetic native-layout packages**, with tiny generated rasters,
asset hashes, parsed STAC, warnings and a per-product support report. It refuses
to overwrite an existing output directory. These fixtures are not real satellite
deliveries and must not be published as observations. The complete pack exceeds
the single-source file-count limit: use individual scene folders or small subsets
for source-staging tests.

```sh
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 128 --memory 2g --cpus 2 \
  --tmpfs /tmp:rw,noexec,nosuid,size=128m --user "$(id -u):$(id -g)" \
  --workdir /output -v "$PWD/extractor:/app:ro" -v "$PWD/tests:/tests:ro" \
  -v "$PWD/test-results:/output" stac-studio-extractor:1 \
  python -B /tests/generate-product-packages.py --output /output/native-sensor-packages
```

Generated evidence is at `test-results/native-sensor-packages/evidence.json`.
Native Python tests are `tests/extractor-products.py`, `tests/extractor-dimap.py`
and `tests/extractor-maxar.py`, run in the same extractor image with `/app` and
`/tests` mounts. Public-sample checks explicitly skip when their optional
downloaded evidence is absent. Sources and exact unsupported profiles are
recorded in the reader modules and compatibility inventory.
The image must be rebuilt from `extractor/Dockerfile` during an approved Studio
deployment to include the new reader modules; validation mounts do not update
the live worker image.

### Native-reader and preview deployment

Release `2026-11-02T18-01-45-901Z-1bc8a562` is active at
`https://studio.example.org:8450/` (Tailscale required).
Studio was restarted with the existing Geoportal, Harvester and source
configuration; automatic ingestion remains explicitly disabled. Existing
in-memory Studio sessions were cleared; source files, saved browser workspaces,
receipts and existing catalog records were not modified.

The rebuilt `stac-studio-extractor:1` image is
`sha256:d7d5b7797526f429e2f019648dad375ed9e9b9d6219ba9bd1f559b8f4e53308e`.
The previous image remains tagged `stac-studio-extractor:previous-20261102-native`.
Its embedded extraction and reader module hashes match project source. Native
checks ran against the built image, without mounting candidate reader code.
The deployment passed typecheck/build, 61 focused Node checks (3 skipped),
6 desktop/phone-emulated fixture browser checks and 84 native image checks
(3 optional public-sample checks skipped). These checks do not expand the
documented partial sensor coverage or establish real vendor-delivery validity.

Live HTML and all 56 current/retained JS, CSS, font and WASM resource hashes match
through loopback and Tailscale. Old assets remain available for open tabs.
Four fresh deployed desktop/phone-emulated checks passed with all non-GET API
requests blocked; none were attempted. Sign-in presentation and existing
Harvester/source availability remain intact without publishing test records.
Evidence is under `.releases/2026-11-02T18-01-45-901Z-1bc8a562/`, including
`native-release-verification.json`. Geoportal and Harvester container start
times and image IDs are unchanged. Studio's managed host service is
a private terminal record.

## Local Harvester

The approved first workflow is **Studio catalog → Harvester → verified local
staging → Studio's authenticated Geoportal publisher**. Harvester receives no
Geoportal username, password or token. It only reads generated metadata from a
temporary, loopback-only source server and writes JSON to a local staging
directory. Studio requires the entire batch to match the reviewed catalog,
then rechecks destination conflicts before making any Geoportal writes.
No schedules, cleanup/deletion of Geoportal records, overwrite retries or
imagery-file transfers are enabled in the live manual workflow. The disabled
automatic Studio worker can initiate new staging runs on its own approved
schedule; Harvester itself is not reconfigured or given recurring tasks.

The official Harvester 4.0.0 WAR is pinned to SHA-256
`178f2dcd4fc1a4fdafc77570fb885bc83cc7c714f231d9250eca4a1a4f3899a9`.
`harvester/Dockerfile` pins Tomcat 11.0.22 / Temurin JDK 25 by image digest.
The isolated Compose project uses a non-root user, persistent H2 state, a
project-local output mount, a 1,280 MiB memory limit and two CPUs. It does not
join or modify Geoportal's Compose project.

```sh
docker compose -f harvester/compose.yaml up --build
STUDIO_GEOPORTAL_CONFIG=config/geoportal.json \
STUDIO_HARVESTER_CONFIG=config/harvester.json node server.mjs
```

Harvester's native UI/API is at `http://127.0.0.1:5184/harvester/` on the Mac.
The stock application authentication filter is disabled, so this service must
remain bound to loopback: **do not expose it through Tailscale, a public port or
Studio's public routing**. The intended phone UI remains Studio, with its
existing destination-specific sign-in, review and explicit confirmation.
The catalog source server binds loopback port 5185; Docker reads it using
`host.docker.internal`. This server serves only the exact active job's generated
JSON paths, never files from the workspace. Its links expire when the job ends.

`config/harvester.json` enables the staging workflow for the `local` destination
only. Azure retains the existing direct-publishing workflow. Publication
receipts include Harvester task/process IDs and staging verification status.
Per-job source manifests, native history and staged JSON are retained in
`.harvester/output/<receipt-id>/`. These contain metadata and asset URLs but no
Geoportal credentials. Do not retry an uncertain run or rerun a saved native
task: its temporary source URL is no longer available. A restart does not
automatically resume an interrupted import.

The native STAC connector follows `child` and `item` links. A definition-only
Collection or a FeatureCollection download is not a substitute for this linked
catalog. The ZIP can be hosted elsewhere for another Harvester, but Geoportal's
current **Import Collection** button does not accept a complete ZIP.

Native staging was exercised with two explicitly illustrative items: the actual
Harvester wrote both JSON documents unchanged and reported no failures. This
does not establish real Geoportal authentication, publication or raster access.
The integrated native check also passed with two items and a synthetic
Geoportal destination, including persisted-record and search read-back.
The first real single-item pilot exposed a staging-count bug: Folder output
adds three source-URL directories, which were incorrectly counted against the
item-file limit. Staging now counts records separately, with bounded directory
traversal. The native integration check covers both one- and two-item batches;
the failed pilot's saved output can be verified without rerunning its task.
The subsequent real pilot passed staging and created `satellite-harvester`,
but Geoportal rejected its item with HTTP 400. The original response detail
was not retained, so the precise rejection is not yet established. The deployed
Studio update retains a bounded,
credential-redacted validation message and the failed API
method/path in its receipt. Partial status distinguishes collection creation
from item acceptance.

A subsequent real pilot stored `rumicucho` in `satellite-harvester-v1` and made
it searchable. Studio's JSON-only Accept header caused a 406 HTML response;
the deployed Studio now requests both GeoJSON and JSON. Raw acquisition time was correct,
but Geoportal's STAC projection returned its indexing date. Studio now reports
that mismatch instead of claiming verification or retrying the import.
Catalog modification dates are separately intentional Geoportal presentation.

New publication payloads derive a top-level description and `links_s` from
reviewed STAC properties/data assets, because Geoportal's Catalog cards and map
actions consume those fields. They are not added to portable STAC exports.
Ownership, keywords and access permissions are never fabricated. Raw metadata,
reviewed extension properties, assets and these presentation fields are checked
after publication. Search compares STAC fields separately from Catalog-only
fields, allowing additional server properties without losing reviewed values.
A map link is not evidence that the actual raster renders.
For testing, use new collection **and globally unique item IDs**; existing records
are neither repaired nor deleted automatically.

Before any item submission, this update waits up to ten read-only collection
list checks (500 ms between checks) for matching metadata in the collection
index. Geoportal's item transaction validates collection existence through
that search index; an immediate document read alone does not establish index
readiness. Timeout or mismatched metadata stops the import without item writes.
This closes a timing gap without retrying any mutation or changing Geoportal.
The first readiness probe also found that the Folder output requires its target
directory to exist; the adapter now creates a fresh per-job directory before
submission. The failed probe's receipt is retained rather than hidden.

```sh
node --experimental-strip-types scripts/harvester-smoke.mjs
```

Run the smoke check only while Studio's source server is stopped (both use port
5185). It creates a new local task and staged sample records, not Geoportal data.
It fails if counts, errors or any item metadata differ from the expected batch.
The optional integrated native check uses source port 5186 and a synthetic
Geoportal destination; it verifies the real Harvester-to-publisher handoff
without writing to Local or Azure Geoportal:

```sh
STUDIO_TEST_HARVESTER=1 node --experimental-strip-types --test \
  --test-name-pattern='native Harvester' tests/geoportal.test.mjs
```

Existing STAC imports retain geometry, properties and secondary assets; stale
self/root/parent/collection links are replaced by a relative companion collection
link for downloads, or by the approved server link during publication.
Offline exports do not require or contact a Geoportal destination. JSON import
supports closed Polygon/MultiPolygon geometry within a non-antimeridian bbox.
The editor uses a single acquisition timestamp; interval-based sources need an
explicit representative time. Unknown extension schemas are retained, not validated.

Limits: 20 sources, 500 files per source, 20 items per draft batch, 5 MB per JSON
file, 4 GB per GeoTIFF. Folder scans stop at 2,000 entries or 32 nested levels.
Directory selection uses the browser's read-only File System Access picker where
available; unsupported browsers use the Calcite individual-file input. Device
selection does not establish persistent NAS or server access.
Checks cover required core fields, valid UTC dates, geographic bounds, IDs and
stable HTTPS URLs. Signed or credential-bearing links are rejected. This is **not
full STAC/extension schema validation**, asset-access validation or publishing approval.
Sentinel SAFE XML/JP2 ingestion remains future work.

## Geoportal handoff

The two downloads have different purposes:

| Download | Destination | Result |
| --- | --- | --- |
| `*-stac-collection.json` | Manual upload using Geoportal **Import Collection** | Creates the collection with direct imagery asset links, not searchable item records |
| `*-stac-items.json` | Authenticated `POST {catalog}/collections/{id}/items` | Ingests the STAC Items into an existing collection |

No Geoportal URL, publishing configuration or sign-in is needed to download either
file. Collection downloads have `links: []`, not assumed `self`, `root` or API
`items` URLs. Items retain their collection ID and link to
`./<collection-id>-stac-collection.json` (including the `-sample` suffix when
applicable). Keep the two downloads together with their original filenames.
These are a collection definition and a batch of items, not a fully navigable
static catalog or an archive containing individual item JSON files.
Studio's batch importer replaces relative collection links with destination API
links. Other ingestion tools should likewise resolve/rewrite those links for
their destination rather than treating a local companion filename as a server URL.

Stable imagery asset URLs are still required and are preserved; changing a
Geoportal destination does not move imagery or change those URLs. The import
destination is selected only in **Import entire collection**. Saved workspace
URLs are retained as import preferences and do not enter exported catalog links.
Use a new collection ID for Import Collection; the importer rejects duplicates.
Collection IDs are now limited to 25 characters because Geoportal's items API
rejects longer IDs, even though its collection-creation validator accepts them.
Older saved drafts with longer IDs remain editable but must be renamed to export.

Collection JSON uses STAC 1.1.0 with a top-level ID, description, links, spatial
envelope and temporal interval derived from the reviewed batch. It includes
one standard collection `assets` entry per reviewed image, with its direct HTTPS
URL, title, acquisition time and available media type/roles. Geoportal preserves
collection assets and displays them in collection information; this does not
populate its View Items/search index or promise raster previews. Original item
geometry and secondary assets remain in the optional Items JSON export.
The collection includes
`providers: []`, required by Geoportal, without inventing a provider.
`license: "other"` is a draft marker, not a grant of rights or a verified license.
Supply accurate license/provider metadata before publication. Item JSON preserves
the existing STAC Item export behavior and does not embed items in the collection.

Read-only inspection of the deployed `CollectionsPanel.js` confirmed that Import
Collection posts only the collection definition. The matching `StacHelper.java`
validator requires type `Collection`, `stac_version`, ID, description, license,
providers and extent. `STACService.java` accepts Feature/FeatureCollection payloads
at the separate items endpoint. The inspected collection panel has no batch-item
file import action; its metadata upload dialog is not a verified STAC item importer.
Do not pass Items JSON to Import Collection or assume collection import follows
links and loads imagery.

Downloads remain offline and unchanged. The subsequently approved **Import entire
collection** action avoids manual per-record uploads using the existing Geoportal
API. It does not modify Geoportal code/configuration or reuse Pocket Agent sign-in.
Only a signed-in user's separate confirmation initiates publication.

### Optional whole-batch import

1. Prepare and review 1-20 real imagery items, with stable HTTPS asset URLs.
2. Select **Import entire collection** and sign in privately using the destination
   Geoportal account. Studio checks `/rest/geoportal` for publisher/admin permission.
3. **Review entire batch** checks the destination's actual collection state and
   global item IDs without writes. Review the destination, account, collection ID,
   item count, and whether Studio will create a collection or fill an existing
   matching empty one.
4. Confirm publication authority and the public-readability warning, then select
   **Confirm and import all items**, or **Confirm and add all items** for a matching
   empty collection. One user action submits the whole batch through the existing
   STAC API, creating the definition only when it is absent.
5. Studio compares saved collection/item metadata, geometry, URLs and acquisition
   time, and verifies each item's searchable collection membership. Download the
   receipt or open Geoportal. Asset accessibility and raster rendering are separate
   consumer checks, not implied by verified ingestion.

The **Geoportal STAC API URL (import only)** field and Calcite destination picker
control authenticated import, not export generation or export validation. The
picker updates the URL; editing the URL updates the picker. The environment's
configured default initializes only an untouched empty field, never an edited or
restored workspace. The existing workspace `catalog` field remains compatible and
stores this import preference. Changing destinations clears publication
confirmation and sign-in, clears password fields and attempts to revoke the old
session. It does not change download bytes or reset the metadata review
acknowledgement. Credentials and receipts remain isolated by destination.

There are no Azure/local branches in the import logic. Destinations are supplied
by server configuration rather than frontend source. An unapproved import URL
disables authenticated import and displays an explicit warning; it never falls
back to Azure. Empty, invalid or unapproved import URLs cannot block offline
exports or previews. Saving still requires clearing/correcting an unsafe import
URL so credentials cannot enter workspace storage. This is not an arbitrary credential
forwarder or unrestricted URL proxy. The deployed destination interface described
above adds approved URLs without a restart. In the ArcGIS-first release,
the approved Studio owner manages connections; server configuration continues
to establish the default destination and original source/Harvester bindings.

At review, an absent collection produces a **create** plan. An existing collection
produces a **complete-empty** plan only when its core metadata, assets and extents
match the reviewed batch, and its items response confirms zero matches and no
features. Missing count evidence is an error, not zero. Confirmation repeats the
metadata, emptiness and global-ID checks. Completing an empty collection never
POSTs/PUTs its definition; only the item records are added. Nonempty collections,
different definitions, samples, invalid geometry/dates, signed URLs and existing
item IDs are rejected. Partial prior imports use read-only receipt reconciliation,
not automatic retry or an unreviewed append.
Provider metadata stays empty and collection license stays `other`; no rights
are invented. Publication consent explicitly acknowledges this.

Set `STUDIO_GEOPORTAL_CONFIG=config/geoportal.json` when starting `server.mjs`.
The checked-in configuration contains an exact Studio HTTPS origin, a
`defaultTarget` ID, and a `targets` array of unique `{ id, label, target }` entries,
with optional `authentication` settings documented above.
Local Geoportal is the testing default; Azure remains available. It contains no
credentials. Legacy single-`target` configurations remain supported. Absent configuration disables
publishing while retaining local exports after Studio ArcGIS sign-in. Existing Geoportal HTTP Basic support
is retained over HTTPS unless a different method is explicitly configured.
Browser OAuth requires its own approved Studio client and callback. Identity,
authorization failures, network failures and conflicting IDs are distinct errors.

Credentials are held in server memory for a session of at most 30 minutes, never saved in
workspace storage, receipts, static files or logs. Secure HttpOnly host-only cookies
use SameSite=Strict; mutation requests additionally require an exact Origin and a
session CSRF value, including protection against other ports on the same host.
Cookies do not isolate mutually untrusted server applications sharing a hostname:
run Studio on a dedicated hostname for such deployments. Sign-in is rate-limited.
The backend sends credentials only to the configured HTTPS provider and selected target, refuses redirects,
and bounds request/response sizes and remote request time.

Routes are namespaced as `/api/geoportal/{destinationId}/{operation}`. The public
configuration endpoint lists approved destinations; an unknown destination is
rejected before any credentials are forwarded. Legacy unscoped routes are allowed
only for single-destination configurations. Existing tabs must reload after a
multi-destination deployment.

Review expires after 10 minutes. A stable receipt ID makes repeated confirmation
idempotent. Imports run on the Studio server after the initiating browser request
completes; closing the tab does not cancel them. Writes are sequential, stop on the
first failure and are **never automatically retried**. Conflict checks run at review,
again before publication, and immediately before each item write. Studio serializes
its own overlapping IDs. Geoportal's API does not expose an atomic cross-client
create-only transaction; do not concurrently import the same IDs from another tool.
Each import has a request budget of 6 seconds per item, between 10 and 30 minutes
(originally a flat 10 minutes), capped by the remaining sign-in
lifetime. Expiry stops further requests; an already submitted write can still
finish and must be reconciled.

Receipts are atomically persisted with owner-only permissions in `.studio-publish/`
outside the served `dist` tree. They include account, destination, timestamps,
expected metadata and per-item outcomes, but no credentials. Retain them as audit/
recovery records; there is no automatic deletion. With encrypted storage on
(2026-12-11) they are sealed database rows written item by item instead, and the
first start moves any earlier `.studio-publish/` files in. Session storage keeps only the
current receipt ID per destination for tab reload recovery. Save workspace explicitly before
closing/reloading if you want to retain an otherwise unsaved draft.

A partial, mismatched, interrupted or uncertain write is never reported as success.
**Check result (no writes)** re-reads Geoportal without resubmitting anything; it
requires the same signed-in account. Server restart ends sign-in and interrupts
active work, but preserves receipts. Re-sign in to inspect the tab's receipt.
Missing items are not silently retried or deleted. A collection created before a
failure remains on Geoportal; resolve its receipt with the catalog administrator
before choosing new IDs. There is no overwrite, rollback, automatic resume or
publication to a different target.

Backend and browser fixtures use synthetic credentials and APIs. Read-only Azure
probes confirmed the public identity, collection and raw-metadata response
contracts. These do not prove a real user's Basic sign-in or a live authenticated
import; the first real import still needs the user's confirmation in Studio.

### ACS/S3 implementation reference

The supplied [EsriPS/SDM `acs_stac` reference](https://github.com/EsriPS/SDM/tree/2758205088a6e381bcc84831d085b7e3b92c191c/scripts/acs_stac)
was reviewed: README, `acs2stac_noarcpy.py` and `config.py`. Its useful separation is
source enumeration/metadata extraction, asset URL construction (`asset_url_base`),
item generation, then distinct storage-upload and Geoportal publishing steps.
`build_publish_targets` resolves collection endpoints separately from asset paths.
Some templates can still use a destination host, so this is not a ready-made
portable export implementation.

Studio applies the separation without executing/copying those scripts, adding
S3 access, changing authentication or enabling overwrite-on-conflict. It retains
its explicit missing-metadata errors, reviewed geometry, acquisition dates,
unknown-rights warnings and no automatic write retries. Publication generates
server links from the approved destination; downloads remain destination-neutral.
The STAC 1.1 Collection schema requires a links array but not a hosted self URL,
and Item collection links allow relative references. Full extension/schema
validation remains a separate requirement.

### Portable export rollout (2026-11-02)

Release `2026-11-02T10-12-43-493Z-a8c5c489` is active at
<https://studio.example.org:8450/> (Tailscale required). Only Studio was
restarted; Geoportal and storage were not changed. Save unfinished work before
refreshing an older tab.

The candidate passed 55 unit/API checks and build/typecheck. Sixty desktop/phone
cases were covered: 56 passed the combined run and four passed focused reruns
after updating stale help wording and explicit post-reload workflow navigation
in the tests. Checks include destination-free exports with publishing disabled,
exact relative companion filenames, unchanged metadata/assets/geometry,
destination-independent previews and acknowledgement, workspace persistence and
server-side publication link binding for both targets.

Four fresh desktop/phone live checks passed, including downloading and parsing
both JSON files with the import URL cleared, and confirming no mutation requests.
Hashes matched for 589 current/retained runtime and project resources at both
loopback and Tailscale; the unchanged Calcite JSON library was excluded from that
HTTP sweep, while activation checked all files on disk. Logs, screenshots and
delivery evidence are retained in
`.releases/2026-11-02T10-12-43-493Z-a8c5c489/`.
No real sign-in, collection publication or imagery-access validation was performed.

### Dynamic destination rollout (2026-11-02)

Release `2026-11-02T09-30-57-576Z-65f7c64b` is active at
<https://studio.example.org:8450/> (Tailscale required). Only Studio was
restarted. Geoportal, its configuration/data and Tailscale routes were unchanged.
Existing tabs should save their workspace before refreshing. Restored workspaces
retain their chosen Catalog URL rather than being forced to the Local default.

The candidate passed 52 unit/API checks, typecheck and an isolated build.
Forty desktop/phone scenarios were covered: 36 passed the combined run; the four
remaining cases passed focused reruns after correcting test selectors for the
new picker and its rendered Calcite options. Checks include stale-session
invalidation, default/edited/restored Catalog URLs, both destinations, receipts,
empty-collection completion and the reported `satellite-poc` / `rumicucho` case.
Dark/enlarged picker screenshots and keyboard focus were inspected.

Six fresh desktop/phone checks passed against the Tailscale deployment without
signing in or publishing. Each of the loopback and Tailscale endpoints returned
matching hashes for 7,542 current/retained script, stylesheet, font, WASM, JSON,
TIFF, PDF, ZIP and active HTML resources. Release manifests and delivery evidence
are under `.releases/2026-11-02T09-30-57-576Z-65f7c64b/`.

No real collection was populated during deployment. A user must sign in to the
selected destination, review the same imagery batch and explicitly confirm.
Real authenticated ingestion and consumer asset access remain acceptance steps.

Validation for the native-assets candidate: 33 unit/API checks and 10 focused
desktop/phone checks passed (8 in the initial run and 2 after updating an
outdated help-text assertion); typecheck/build passed. The earlier two-download
implementation also passed 24 desktop/phone checks. The generated collection passed
the official STAC 1.1.0 Collection schema with format checking, including a
missing-ID negative control. The deployed Geoportal import handler was exercised
in isolation: it rejected the old item batch, accepted the collection payload,
and rejected duplicate IDs. Its write operation was stubbed; this is not evidence
of a persisted collection or ingested items. Importer SHA-256:
`498c73582299efa01093b300c262155f85287438682cafc1d9c00a3dfd932b2c`.
Actual desktop/phone downloads containing both real aerial assets also passed
the official Collection schema. Browser evidence is under
`test-results/native-collection/` and `test-results/native-collection-help/`.

Native collection release `2026-11-01T20-22-20-988Z-a8bca550` was activated without
a server restart or route changes. All 4 live desktop/phone checks passed,
covering collection/item downloads and both real aerial folders. Hashes matched
for 38 current/prior resources on both loopback and Tailscale, including the
unchanged v1 PDF, archives and real TIFFs. HTML SHA-256:
`572f85506b4ed41be4b5d7c13a80acda313e74be8a22df3d762ea5aa85ba9a52`.
Release manifests, delivery verification, validation logs and live evidence are
retained in `.releases/<release-id>/`. Geoportal was not modified and no records
were published. This release fixes native collection format/download, not a
manual ingestion path for searchable imagery items.

Batch-import release `2026-11-01T20-44-38-617Z-10700f98` was activated after the
45 unit/API checks and build passed. The final backend was also checked separately:
all 12 publisher cases passed. The focused desktop/phone suite covered 32 cases:
30 passed initially, and the two outdated help-copy assertions passed after their
expectations were updated. The receipt-completion race found during the broader
unit run was fixed and has a dedicated regression test.

Only the Studio Node service was restarted, with
`STUDIO_GEOPORTAL_CONFIG=config/geoportal.json`; the Blob connector remains disabled.
No Geoportal configuration/code or Tailscale routes were changed. Current/prior
frontend assets and immutable test resources matched hashes for 590 resources at
both loopback and the Tailscale URL. HTML SHA-256:
`56ab5ebdb797911c030bd7f532bc25232c553e85f4dbbde4d623b46b338811d0`.
Cross-origin and unauthenticated publication requests were rejected, and static
POST requests remain disallowed. Evidence is in the release's
`delivery-verification.json` and `test-results/batch-publisher-*`.
Fresh, credential-free desktop/phone checks confirmed the configured destination
and private sign-in form; all 8 live browser checks passed, including offline
collection downloads and both real aerial sources. Publishing-flow checks used synthetic APIs. Validation
did not sign in to Azure Geoportal or publish real records. Real sign-in, a
user-confirmed import and consuming-application asset access remain live
acceptance steps, not outcomes established by deployment.

## Run

For a clean deployment, use the prebuilt application archive described in
[INSTALLATION.md](INSTALLATION.md). Create it with `npm run package`: this builds
into `.validation-dist`, copies an explicit runtime/public-asset allowlist and
writes an archive, file manifest and SHA-256 checksum under `.packages/`.
It excludes installed dependencies and all existing private Studio settings,
receipts and connection state. Install production dependencies in the extracted
directory with `npm ci --omit=dev --ignore-scripts`.

Set `STUDIO_PUBLIC_ORIGIN` to enable a fresh installation with no seeded
Geoportal destinations. After ArcGIS enrollment, the operator can save the first
destination in Connections; it becomes the default and survives restart.
Existing server-configured destination files retain their validation and
permissions. Optional storage, Harvester and automation configurations are not
activated by initial setup.

The following commands are for a source checkout:

Requires Node 24+.

```sh
npm ci
npm run build
npm test
npm run release -- .build
STUDIO_PUBLIC_ORIGIN=https://studio.example.org npm start
```

`build` writes `.build`, never the live `dist` directory. `release` is an explicit
deployment operation: run it only after reviewing the candidate and authorizing
activation. For checks without deployment, use `npm run test:browser`.

The server binds only `127.0.0.1:5182`. It serves `dist`, not source or
dependencies. Static files permit GET/HEAD, Blob routes accept GET only, and the
separate `/api/geoportal/` routes permit their documented GET/POST operations.
Calcite icons/translations are copied locally. CSP permits only same-origin
connections unless Blob is configured, when Microsoft's sign-in endpoint is added.
Tailscale Serve can expose this loopback listener privately; it is not a public
Funnel deployment. Do not reuse occupied routes or restart unrelated services.

## Organizational Azure Blob setup

The user pastes `https://account.blob.core.windows.net/container/optional-folder`.
The backend validates and restricts that path to configured roots before accessing
storage. Standard Azure public-cloud endpoint names are supported, including when
they resolve through an approved private endpoint; sovereign/custom endpoints and
SAS/key authentication are not supported. No public network/storage policy is changed.

Production setup requires separate administrator approval:

1. Host the backend on managed-identity-capable Azure compute behind HTTPS. Grant
   that identity **Storage Blob Data Reader** on the approved containers, verifying
   its actual runtime read and network path. The code uses `ManagedIdentityCredential`
   only, never a developer CLI account or Pocket Agent credentials.
2. Register a single-tenant API requesting **v2 access tokens**, expose the delegated
   scope `access_as_user`, and define the user/group app role `Imagery.Reader`.
   Assign the intended users/groups to that role.
3. Register the browser SPA, allow its delegated API scope (with organizational
   consent as required), and register the exact HTTPS
   `<publicOrigin>/auth-callback.html` SPA redirect. The backend validates issuer,
   audience, tenant, browser client (`azp`), expiry, scope and role on every request.
4. Copy `blob.config.example.json` to a non-served configuration file and replace
   its illustrative values. Set `STUDIO_BLOB_CONFIG` to its path. `publicOrigin`
   has no trailing slash. `allowedRoots` contains 1-20 approved container/folder
   URLs. An optional `managedIdentityClientId` selects a user-assigned identity;
   omit it for system-assigned identity.
5. Deploy the matching frontend **and** `server.mjs`, `server/`, `src/blob-location.ts`,
   `src/workspace.ts`, `src/domain.ts`, `src/iso-metadata.ts` and runtime dependencies, then perform a
   separately authorized targeted restart. Static release activation alone does
   not update a running backend. The current Mac demo runs the new backend with
   Blob explicitly disabled; no Azure identity or storage grants were configured.

All users with the application Reader role can read all configured roots. This
is an organizational connector, not arbitrary personal storage access or per-user
container ACL delegation. The backend's managed identity is not the signed-in user.
Changing those authorization semantics requires a separate design decision.

The SPA uses MSAL popup sign-in and memory-only token caching. Tokens go only to
this app's same-origin API; the backend uses its own managed identity for storage.
Disconnect clears the app cache, not the user's wider Microsoft session. After
reload, sign in and refresh a saved Blob source. Tokens/SAS are never placed in
workspace metadata, URLs, exports or application logs.

`/api/blob/config` exposes only public sign-in settings or an explicit disabled
state. Missing configuration disables Blob; invalid configuration stops startup.
`/api/blob/list` requires authentication, scans at most 2,000 entries / 500 TIFFs
and verifies up to 16 bytes from one eligible file. Empty listings do not claim a
verified byte read. `/api/blob/content` rechecks authorization and scope, requires
an ETag and a single range of at most 1 MiB. Each file's header extraction is bounded
to 16 MiB and 30 seconds. No full-file response fallback, uploads or mutations exist.
Skipped formats are reported (up to 20 names); empty/oversized files remain visible
but unselectable. Empty local folders and Blob prefixes are shown as having no
supported imagery, not mistaken for failed authentication. Distinct errors cover denial, missing resources, changed blobs,
capacity limits and unavailable identity/network service.

Generated Blob asset URLs are unsigned storage URLs, **not public-access claims**.
Consumers need their own authorized storage access, or an independently approved
asset-serving endpoint configured as the asset base. Neither this application's
sign-in nor the Pocket Agent session transfers to Geoportal/STAC consumers.

Tests use local signed tokens, mocked storage and synthetic browser OAuth responses.
They exercise authorization and real GeoTIFF header parsing through bounded ranges;
they do not establish live Entra registration, managed identity access, Conditional
Access compatibility or native phone popup behavior.

## Manual UI acceptance kit

The test instructions are a **separate PDF**, not another application screen.
The immutable **v1 PDF applies to the previously deployed manual-registration
workflow**. Its imagery remains useful with the new flow: load the source, uncheck
unwanted images, then Create STAC. Do not repeat its Register/reselection steps in
the updated UI. Catalog URL instructions and expected hosted collection links in
older fixtures also predate portable exports: use the import-only URL only when
publishing, and expect relative collection links in newly downloaded items.
Do not regenerate or overwrite published v1 assets.
The compact UI keeps task actions, field labels, status and validation visible;
source/inventory explanations, metadata provenance, format limits and publication
guidance are behind labelled information icons opening Calcite popovers. Help
supports tapping, keyboard activation, Escape, outside-click dismissal and focus
return, with bounded scrollable content on phones. The export acknowledgement and plan-only cloud
warnings remain visible. Long batch titles are clamped, with the full title still
available in the item's accessible name and editor.

Versioned resources copied by the normal build:

- `public/test-kit-v1/guide.pdf`: real two-folder walkthrough, source/attribution
  cards and A-Z acceptance scenarios with inputs and expected results.
- `public/aerial-test-v1/`: two **real UAV orthophotos** in separate folders,
  Rumicucho Ruins (Ecuador) and Santiago de Chiquitos (Bolivia), downloaded in
  full from OpenAerialMap. CC BY 4.0 attribution and source dates are included.
- `public/aerial-test-v1.zip`: those folders plus `sources.json` and attribution.
- `public/test-kit-v1.zip`: small synthetic imagery, changed-file variants,
  valid/invalid STAC, bounded limit fixtures, expected output, PDF and scorecard.

Live downloads: [31-page PDF](https://studio.example.org:8450/test-kit-v1/guide.pdf),
[real aerial ZIP, 29.67 MB](https://studio.example.org:8450/aerial-test-v1.zip),
and [synthetic ZIP, 0.49 MB](https://studio.example.org:8450/test-kit-v1.zip).
All require Tailscale. The real folders are `01-rumicucho-ecuador` and
`02-santiago-bolivia`, with one original GeoTIFF each (30.46 MB combined).

Use a disposable test browser profile; a new normal tab shares saved data.
Do not select the entire edge-case pack as an imagery folder. Each real folder
contains one TIFF; define it as a separate source. The real acquisition metadata
is an interval: the guide explicitly uses its start as a representative test
timestamp, not an exact exposure time. The UI does not automatically attach
licence/provider metadata to newly extracted STAC; retain the attribution file.

Preparation uses existing Node/GeoTIFF/Playwright dependencies and the host `zip`
utility; no backend or cloud credentials are required:

```sh
node scripts/download-aerial-test-data.mjs
npm run prepare:test-kit
npm test
npm run test:browser
```

Downloads are pinned to two catalog IDs and capped at 30 MB per TIFF. Existing
files are reused; metadata/header mismatches stop preparation. PDF generation
uses local Chromium. Once delivered, **freeze v1 artifacts**: change versioned
paths before regenerating published files. Safe release refuses different bytes
at an existing non-HTML path, including PDFs and ZIPs. Normal builds only copy
the prepared files; they do not redownload imagery or regenerate the PDF.

Manual testing does not establish production readiness. Native folder support,
physical-phone file providers, controlled storage failures, timing races, very
large inputs, full schema validation and future cloud/publishing features have
explicit limitations in the PDF.

## Private draft deployment

- URL: https://studio.example.org:8450/ (Tailscale required).
- Project directory: `/path/to/stac-ingestion-studio`.
- Tailscale Serve routes HTTPS port 8450 to `http://127.0.0.1:5182`.
- The initial launch recorded managed host terminal (identifier omitted)
  with `npm start`. This is a historical launch record, not an auto-start service.
- Existing Tailscale routes and the Geoportal deployment are separate and unchanged.

The initial server was replaced by an authorized targeted restart on 2026-11-01.
The current managed host terminal is (identifier omitted),
running `node server.mjs` from this project. It is not an
OS auto-start service. Tailscale routes were not changed.

**Current single-screen STAC release (2026-11-01):**
`2026-11-01T18-26-58-670Z-67a580cc` activated the tested `.validation-dist`
without restarting the server or changing routes. Create STAC now combines
metadata review, validation, acknowledgement and download. Prior assets and the
v1 test kit were retained. Both loopback and Tailscale returned matching hashes
for 33 current/prior resources per endpoint; Blob remains explicitly disabled.
All 8 live desktop/phone checks passed, covering automatic imagery, both real
aerial folders, sample download, and single-screen validation/preview/removal.
HTML SHA-256: `581369457813ae482e1d9dce42ee41c545ebdfe3576819e696620d794f2ab140`.
The manifest, previous HTML, `delivery-verification.json`, validation logs and
live browser evidence are retained in `.releases/<release-id>/`.

**Previous information-icon and automatic-imagery release (2026-11-01):**
`2026-11-01T16-54-05-483Z-155ac23e` activated the checked `.validation-dist`.
Repeated explanatory text and help accordions were replaced with labelled,
tappable Calcite information popovers. The redundant Workspace header was removed.
Blocking errors, access warnings and the export acknowledgement remain visible.
Both loopback and Tailscale returned matching hashes for 32 resources per endpoint,
including current/prior JS/CSS, the popup callback, PDF, archives and real TIFFs.
The new Blob API reports disabled and rejects listing with 503; this is not a claim
of live Azure access. All prior assets were retained. The release manifest, HTML
backup and `delivery-verification.json` are in `.releases/<release-id>/`.
Ten fresh private-URL desktop/phone checks passed: all information popovers,
enlarged/dark help, compact source controls, automatic imagery-to-review, both real
aerial folders through export, and saved-workspace recovery. These are browser
emulations, not physical-phone picker or live Microsoft-policy verification.

**Previous compact UI and test-kit release (2026-11-01):**
`2026-11-01T13-55-29-793Z-7e2d5df1` activated the checked `.validation-dist`
without a restart or route change, retaining all prior assets. Typecheck/build,
23 unit checks and the 30-check desktop/phone browser suite passed; six focused
kit checks passed again after final packaging and extended real-data assertions.
Four fresh private-URL browser checks then verified the compact UI and both real
datasets through registration, extraction, JSON download and save/reload.
Both loopback and Tailscale endpoints returned matching bytes for 29 checked
resources, including the PDF, both ZIPs, both TIFFs and current/prior JS/CSS.
The PDF has 31 pages with one page per A-Z case; both archives passed integrity
and manifest-hash checks. Saved logs, exports, screenshots, PDF previews and
delivery hashes are under `.releases/2026-11-01T13-55-29-793Z-7e2d5df1/`.
These browser checks use phone emulation, not a physical phone's native picker.

**Previous verified workflow release (2026-11-01):**
`2026-11-01T12-33-20-742Z-ba23acf4` activated the tested `.validation-dist`
without restarting the server or altering routes. Typecheck, 20 unit checks and
24 desktop/phone-emulation browser checks passed. Fresh desktop and emulated-phone
clients completed device-file registration, extraction, correction and JSON
download through the private URL. Both endpoints served matching HTML and 41
checked JS/CSS/icon assets; an already-open client retained its draft and loaded
eight prior decoder modules after activation. This does not establish physical
phone behavior, pixel decoding, remote storage access or Geoportal publication.
The release manifest, previous HTML, screenshots and `demo-verification.json`
are retained in `.releases/<release-id>/`.

Start with **Sources** to define a source. Its imagery loads automatically in
**Imagery**; uncheck unwanted files, then choose **Create STAC** to extract their
metadata and open Review. Correct acquisition times and asset URLs, save the workspace,
then review/export. A source's optional HTTPS asset base is combined with
encoded relative file paths; those URLs are not contacted.

For sample data in the updated source, open **Create STAC → Other ways to add
items → Load sample batch**.
The second sample intentionally needs an
acquisition timestamp. Correct it, acknowledge its limitations,
and download the JSON. These examples are illustrative metadata, not actual
Sentinel imagery. Real GeoTIFF selection reads local headers without uploading.

### Safe release activation

`npm run release -- .validation-dist` activates an already checked candidate
without restarting the existing static server or changing any Tailscale route.
It inventories both trees, rejects changed content at any existing non-HTML path,
copies and hashes new assets, checks that the prior release is still intact, and
atomically renames matching HTML into place last. All old files, including lazy
decoder dependencies, remain available for open tabs.

`.releases/<release-id>/` records the incoming/prior file hashes and a backup of
the previous HTML. `.releases/activation.lock` excludes concurrent activations.
On failure, inspect the saved manifest and actual live HTML before retrying.
Do not automatically delete old asset graphs. Builds into `dist` are rejected.

## Validation

The single-screen STAC update passed typecheck/build, 30 unit/API checks and the
44-case desktop/phone browser suite, including both real aerial datasets. After
making import notices scroll into view once their component layout is ready,
eight focused notification/download checks passed on the final build. Coverage
includes no nested navigation, direct download, lazy preview, invalid-edit
clearing, acknowledgement reset, saved drafts and last-item removal. Screenshots
were inspected on phone and desktop. Evidence is under
`test-results/single-screen-*`; deployment is recorded above.

The automatic-imagery/Blob update passed typecheck/build and 30 unit/API tests.
All 38 desktop/phone browser cases passed across the full run and the focused
rerun after correcting a test's synthetic-file timestamp assumption. This includes
the two real aerial datasets, exclusion without reselection, empty/oversized
selections, recovery, synthetic MSAL sign-in and authenticated range extraction.
Evidence is in `test-results/implementation-logs` and the browser output folders.
That implementation check did not deploy or change Azure access. The subsequent
deployment is recorded above.

The information-icon update passed 30 unit/API checks and typecheck/build.
The full browser run passed 41 of 42 cases; its remaining phone check caught a
subpixel boundary in a test's scroll-to-action assertion. Explicitly centering the
action corrected that assertion; all eight focused phone/desktop help, compact-UI
and sample-export checks then passed on the final build. A real enlarged-text
popover overflow found during the initial checks was fixed before this run.
Evidence is retained in `test-results/slick-final`, `test-results/slick-focused`
and the release's validation logs.

```sh
npm run typecheck
npm test
npm run test:browser
```

The `test:browser` command explicitly runs `build:check`, which builds `.validation-dist`
without touching live `dist`. By default, browser tests
start their own server on loopback port 5183 and never reuse the live demo.
Set `STUDIO_TEST_PORT` if that test port is occupied. `STUDIO_DIST` controls build,
asset-copy and server roots for explicitly scoped builds; it does not deploy them.
After an authorized deployment, set `STUDIO_TEST_URL` to the verified app URL when
running a focused `npx playwright test` check. This explicitly skips the test server
and runs fresh, disposable browser contexts against that deployment.
Use the host toolchain if shared dependencies contain macOS native binaries.
The CSS build preserves Calcite's native `light-dark()` color tokens (Chromium
123+, Firefox 120+, Safari 17.5+), avoiding invalid color proxies from downlevel
CSS transformation. Use current browsers supported by Calcite.

Browser tests cover the three workflow boundaries, source plans, nested folder
paths, repeat loading, saved-workspace recovery, failed extraction, Calcite
menus, sample correction/export, actual tiny GeoTIFF extraction, invalid JSON,
credential-bearing URLs, draft retention during navigation, keyboard focus and
phone layouts, including internal Calcite panel scroll containers and long file
paths/URLs. The JSON preview deliberately scrolls horizontally inside its own
bounded container. Folder-picker tests use synthetic handles; they do not prove native
picker support on a physical phone. Screenshots are saved in `test-results`.
Device emulation does not establish behavior on every physical phone.
Screenshots of the shell are viewport captures: its panels scroll independently.

Review hardening: direct imports lock batch navigation and editing, and apply
successful results together only after all selected files finish. Partial
coordinate inputs are retained independently of the complete numeric bbox, so
navigation and explicit saves do not discard unfinished bounds. Incomplete
coverage still blocks STAC download. Create STAC has no internal workflow
navigation: metadata, validation, acknowledgement and **Download STAC** share one
screen. JSON preview is optional and collapsed; it updates with valid edits and
clears when the batch becomes invalid. Other input methods are secondary, not a
required stage. Saved drafts reopen directly in the editor; removing the last
item restores the source-led empty state. Returning from imagery through Create
STAC appends new items and opens review without discarding the current batch.

Initial delivery (2026-11-01): typecheck/build, 7 unit tests and 6 desktop/phone
browser tests passed. A fresh browser completed the sample JSON download through
the HTTPS Tailscale URL with no browser errors. Local/live HTML, JS, CSS and a
Calcite icon matched the built files; existing Tailscale routes were preserved.
Evidence is saved in `test-results/delivery-check.json` and live screenshots.
