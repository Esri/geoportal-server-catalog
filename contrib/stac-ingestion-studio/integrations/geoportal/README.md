# Geoportal private-asset integration package

Integration package for the inspected Geoportal 4.0.0 AMD application. Installed
on the AGE pilot; the user confirmed signed-in viewing. Live group/revocation
acceptance remains pending. No imagery
service is required. This is separate from
the old Java/SAS gateway discovered on AGE.

## Reviewed deployment inputs

The Studio backend must be reachable privately from the Geoportal reverse
proxy, with its approved source adapter and saved storage connection. Do not
expose Studio editor/admin APIs on Geoportal's origin.

Set `STUDIO_GEOPORTAL_ASSETS_CONFIG` to a private JSON file with exactly:

```json
{
  "version": 1,
  "targetId": "reviewed-studio-target-id",
  "publicBase": "https://geoportal.example.test/geoportal/studio-assets/",
  "portalUrl": "https://portal.example.test/portal",
  "organizationId": "verified-organization-id"
}
```

The target must already use that ArcGIS Portal in Studio's configuration.
`publicBase` must be the target's exact application URL plus `/studio-assets/`.
Missing configuration leaves the existing Studio behavior unchanged; invalid
explicit configuration stops startup. Never use example values on AGE.

## Portal and deployment portability

The bridge does not hardcode the AGE host. Each deployment pins its own target
URL, same-origin asset path, ArcGIS Portal URL and organization ID in this
configuration. The authentication contract supports ArcGIS Enterprise Portal URLs when the
Geoportal application exposes a compatible ArcGIS OAuth credential and
lifecycle. ArcGIS Online hosts are explicitly rejected. The included browser
hook is validated against the inspected Geoportal 4.0.0 AMD lifecycle; another
Geoportal version must be checked before installing the hook.

Portal authentication and Blob access are separate. A registered ArcGIS Server
cloud store does not expose a generic raw-file proxy to this bridge or transfer
its stored credentials to Studio. The bridge reads only through Studio's
separately configured storage adapter. For the AGE pilot, the user selected
separate storage-account-key configuration in Studio because the VM identity
does not have a Blob data role. The key must be entered through Studio's
private storage-connection flow and is encrypted server-side; never retrieve
it from ArcGIS Server, copy it into deployment files, or send it in chat.
Storage account keys grant broad account-level access, unlike a
container-scoped managed identity role. Keep STAC asset URLs private and route
authorized reads through this same-origin bridge. Other providers need their
own separately configured runtime access.

After separate deployment approval:

1. Route **only** the configured `/geoportal/studio-assets/` prefix to this
   Studio backend, preserving the original path, Cookie, Authorization, Origin
   and Range headers. Disable proxy caching and buffering for this prefix;
   never log Authorization, Cookie or request bodies. Use a protected upstream
   transport and block direct public backend access.
2. Install `studio-assets.js` as `custom/studio-assets.js`. Prepend the contents
   of `studio-assets-package.js` to the existing `custom/custom.js`, preserving
   its existing initialization. This registers the same-origin `custom` AMD
   package before startup; without it Dojo resolves the module on the ArcGIS
   CDN and Geoportal startup fails. In the installed
   `app/main/startup.js`, add `"custom/studio-assets"` to the inner AMD dependency
   array alongside `"app/context/AppStarter"` (no extra callback argument is
   needed). This makes loading the hook a prerequisite of creating AppContext
   and starting the app. A separate asynchronous require from `custom.js`
   does not guarantee this ordering and must not be used as a substitute.
   The module patches the installed `AppUser` startup/sign-out lifecycle and
   subscribes to its existing SignedIn topic; review those contracts on upgrade.
3. Keep the existing identity-manager Portal sign-in. No new OAuth app or
   Studio sign-in is introduced. The module sends the active **Portal**
   credential in a same-origin POST header; the backend verifies it at the
   pinned Portal before setting an asset-only HttpOnly cookie. The browser
   never reads remembered-token cookies or persists a second credential.
4. Verify the acceptance gates below before publishing a private-browser
   collection. With configuration present, the existing signed-link publisher
   emits same-origin links for this target only. Other targets are unchanged.

## Publish and verify the intended audience

1. Connect the canonical Blob container or S3 bucket as the **Studio publisher**.
   Verify it can list and read the selected objects. A browser upload, mapped CDN
   URL, registered source name, or Geoportal sign-in is not a storage connection.
2. In **Review metadata → Asset access & viewer groups → Show settings**, enable private Geoportal viewing.
   Load your ArcGIS groups and select the intended audience. Without a group only
   the Studio publisher can read the protected assets. Changing destination clears
   the group selection. Changes require a new publication review. Existing signed
   links do **not** acquire newly selected groups retroactively.
3. Before confirming, check the collection, viewer group IDs and any separate
   consent to create missing source thumbnails. ArcGIS Pro options and offline
   ZIPs are separate: canonical links require the reader's own storage access.
4. On the stored Geoportal item, compare the STAC thumbnail asset `href` with
   the indexed `thumbnail_s`. Both should point to the target's
   `/studio-assets/imagery/` URL. A footprint on the map is not image bytes.
5. Test the **thumbnail itself** as the publisher and a selected group member.
   Expect `200` and a decodable image. A signed-in nonmember should receive
   `403` and an anonymous browser `401`. A group admin or organization admin has
   no special bypass. Do not copy tokens or complete signed URLs into logs.

### When something is missing

| Symptom | Check before republishing |
| --- | --- |
| No assets match the saved connection | Check the canonical unsigned object URLs, Studio account, container/bucket and selected destination. A source folder outside the approved prefix is not covered. For already public or independently hosted assets, leave private viewing off. |
| Review says a bridge is required | Verify the reverse-proxy prefix, exact configured target ID, Portal and organization. A Studio-origin link is not a Geoportal-origin session. Do not make storage anonymous. |
| Publisher sees a preview, member sees nothing | On the member's browser check the bridge session POST and thumbnail GET. `401` means sign-in/asset session, `403` means authenticated but outside the reviewed policy. Check **current membership**, same organization and the policy used when the item was published. |
| Member gets `404` / `502` / `503` | Check whether the object exists, the publisher's source access is still available, the preview was actually written, and Portal verification is reachable. These are not fixed by granting catalog administrator rights. |
| Metadata is visible but the image is not | Catalog record visibility, `thumbnail_s`, the STAC thumbnail asset and permission to stream its bytes are separate checks. Test the actual image URL via Geoportal, not just its item page. |

For S3, a configured workload/profile root is restricted to its listed users,
target and prefix. For Azure managed identity, the operator must **both** enable
`STUDIO_AZURE_MANAGED_IDENTITY=true` and opt a specific approved Azure root into
delivery. For example, inside `roots`:

```json
{"kind":"azure","location":"https://exampleacct.blob.core.windows.net/imagery/reviewed",
 "targetId":"catalog","users":["publisher"],"assetAccess":"managed-identity"}
```

Grant the runtime only the required data-plane read access. Simply enabling
managed identity for discovery does not authorize proxying every blob it can
read. No viewer gets a cloud key or a permanent share URL.

Studio can return a transparent thumbnail error representation without changing
Geoportal: a valid bridge thumbnail requested as a browser image receives a
blank GIF body on authorization denial, retaining HTTP 401/403, no-store and an
`X-Studio-Asset-Error` header. The signed thumbnail reference must match the
requested object, so TIFFs, downloads, range reads and API requests never use
this representation. No private bytes are read; genuine provider/storage
failures retain their errors. Browsers can still log the HTTP denial, and the
Geoportal image element/layout remains in place. Sign-in reload uses the
existing installed hook.

## Session and streaming behavior

Asset sessions are memory-only and capped at five minutes. Browser-supplied
expiry is never trusted. Portal revalidates the credential and live groups on
**every** original/preview/HEAD/range/info request, so upstream expiry or group
revocation fails closed before storage access even within that cap. An expired
or unavailable Portal is a verification failure, not cached success.

Sign-in establishes the cookie and refreshes protected images. The installed
hook renews the short-lived session in a visible Geoportal tab and rechecks on
return from a background tab. Asset clicks also establish a session before
following the existing link. Directly copied links
without an asset session return a sign-in error; open Geoportal first.
Previews are native protected image requests, not a TIFF renderer. Use an
actual PNG/JPEG/WebP thumbnail for TIFF/lidar previews. Original downloads need
the signed URL's `?download=1` option; downloads stream directly without a
whole-file browser Blob. Native original-image links can open as images.

Sign-out clears protected images, waits for pending bootstrap and revokes the
asset cookie before invoking the existing application sign-out. If revocation
fails, the module reports an error and does not claim successful sign-out.
Already-delivered bytes and ongoing streams cannot be recalled.

## Release gates and rollback

Confirm real publisher and selected-group-member reads, unrelated/anonymous
denial, direct Blob denial, Portal outage/expiry and group removal, ranges,
phone/desktop sign-in restoration and sign-out. Confirm no Studio page or
second login, credential URLs, shared caching or whole-original buffering.
Source tests are not live AGE acceptance.

Snapshot the verified Geoportal image/custom initialization and exact proxy
configuration before any separately approved deployment. Rollback restores
those versions, removes only this module/route and unsets the bridge config.
Do not remove existing gateway, raster renderer, credentials or other containers.
Previously published bridge URLs will stop working after rollback and require
explicit catalog reconciliation, not silent fallback to public source URLs.
