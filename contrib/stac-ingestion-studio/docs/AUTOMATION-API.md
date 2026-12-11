# Studio automation API and MCP

Studio exposes the same validated source, review, export and publishing operations
through JSON HTTP and MCP. These interfaces do not bypass ArcGIS sign-in, source
permissions, destination approval, Geoportal publishing roles or publication
confirmation. No catalog deletion, receiver administration or credential tools
are exposed.

## Authentication and scope

The HTTP API accepts either an **ArcGIS Enterprise OAuth access token** issued
to the calling user or the HttpOnly Studio browser session. MCP clients use
OAuth 2.1 authorization-code + PKCE and a separate, short-lived Studio token;
the user signs in to Studio and approves the named client. Each request is
verified against the configured Enterprise organization and scoped to that
user. There is no password grant, `generateToken`, API key, service account,
or token-pasting MCP flow.

For scripts, register an ArcGIS OAuth app for the intended automation client,
use Authorization Code + PKCE with that user's ArcGIS account, and send the
resulting access token as a bearer token. Keep it in a secret store or process
environment; never commit it, place it in a URL, or include it in logs. Studio
validates it against the configured Portal's `/sharing/rest/community/self`.
Expired tokens return `401`; acquire a fresh token through the approved OAuth
flow. The token must represent the Studio operator, an administrator or a member of
Studio's publisher group in the configured organization; any other account is
refused with `403`, exactly as at browser sign-in. MCP client tokens carry the role
granted when the user approved the client. Privileged operations check the account
again live; the token's own expiry bounds how long a later group removal takes to
reach ordinary requests.
Requests without a valid user session return `401` with a `WWW-Authenticate`
challenge that points to MCP's OAuth resource metadata; clients can use it to
discover the supported sign-in flow.

Provision `STUDIO_ARCGIS_TOKEN` through your script's secret manager rather than
typing it into a command or shell history:

```sh
curl --fail-with-body \
  -H "Authorization: Bearer ${STUDIO_ARCGIS_TOKEN}" \
  -H 'Content-Type: application/json' \
  --data '{"collectionId":"field-survey","items":[...]}' \
  https://studio.example.org/api/automation/v1/review
```

The API schema is public at `GET /api/automation/v1/schema`. An OpenAPI 3.1
document is also public at `GET /api/automation/v1/openapi.json`.
**Studio menu → API** opens an interactive Swagger UI explorer in a new tab
(`/api-explorer.html`) that reads that document and reuses your signed-in
Studio session for "Try it out" calls. Operations themselves
require an authenticated user. Browser-cookie POST requests still require the
exact `Origin` and current Studio CSRF header; bearer requests do not use
browser CSRF. Publishing and NAS operations additionally require permissions
at the selected Geoportal. Azure/S3 operations use that account's existing
registered source authorization. A Studio bearer token can establish a
Geoportal session only when both use the same verified Portal and OAuth app;
otherwise that user must connect separately.

Do not copy browser cookies, Studio tokens, or ArcGIS credentials into an
assistant prompt. Sign-out, expiry, or server restart invalidates the relevant
session/token. Existing explicitly configured automatic-source workers remain
separate and unchanged.

Cookie-authenticated POST requests require:

| Header | Value |
| --- | --- |
| `Origin` | Exact configured Studio HTTPS origin |
| `Content-Type` | `application/json` |
| `X-Studio-Session-CSRF` | Current Studio CSRF from `GET /api/studio/session` |
| `X-Studio-CSRF` | Selected Geoportal CSRF for NAS/publishing operations, from its session endpoint |

Keep these session values private. They are never tool arguments or persisted
in API/MCP manifests. Cloud calls internally use the Studio CSRF scope. They do
not accept new storage credentials; configure source access in Studio first.
Responses are not cached.

## JSON HTTP API

Authenticated clients can discover exact input schemas at
`GET /api/automation/v1/schema`. All operations below use
`POST /api/automation/v1/{operation}`.

| Operation | Arguments / result |
| --- | --- |
| `connections` | `{}`; configured destinations and source capabilities |
| `publisher-session` | `{targetId}`; verified account/session status |
| `source-roots` | `{targetId}`; approved NAS roots |
| `source-list` | `{targetId, input: {kind, location, folder?, cursor?}}`; bounded inventory |
| `harvest-stac` | `{input: {url, consent: true}}`; one-time read of static STAC or STAC API metadata |
| `harvest-sdma` | `{input: {connectionId, assetId?, consent: true}}`; without `assetId`, list project assets; with it, list that asset's file names, paths and safe S3 references |
| `source-products-list` | `{targetId, input: {kind, location}}`; native package keys |
| `extract-source` | `{targetId, input: {kind, location, path, size, modified?, etag, consent: true, filenameTimezone?}}` |
| `extract-products` | `{targetId, input: {kind, location, key, consent: true}}`; coherent multi-asset items |
| `review` | `{collectionId, items}`; core errors and optional descriptive gaps |
| `export-catalog` | `{collectionId, items}`; relative-link JSON `files`, ISO `iso` files and review |
| `plan-publish` | `{targetId, input: {collectionId, items, collectionAction?, canonicalAssets?, browserAssets?, assetGroups?, sourceItems?, assignOwner?}}`; use `collectionAction: "append"` only to review appending to that named existing collection, never as a fallback to creating it |
| `confirm-publish` | `{targetId, input: {planId, confirm: true}}`; durable receipt |
| `jobs` | `{targetId, offset?}`; account-scoped receipt page |
| `job` | `{targetId, id}`; receipt state and verification evidence |
| `reconcile` | `{targetId, id}`; inspect the existing outcome without resubmitting writes |

`targetId` must name a configured destination, not a URL, for NAS and publishing
operations. It is optional for cloud source operations, which use their existing
registered account/connection scope, as in Studio's UI; `targetId` does not grant
cloud access or require an unrelated Geoportal sign-in.
`items` are STAC Items, not browser Draft objects. Extraction of a single file
returns the existing metadata report; the caller must prepare a reviewed STAC
Item with known acquisition time and stable hosted asset URLs before publication.
Native product extraction returns the existing multi-item product contract with
source asset references intact. Temporary extraction does not host originals.

`review` returns `ready: false` with per-item core errors when metadata is
incomplete. Optional discovery gaps do not invent values or block otherwise valid
core STAC. Export returns 422 when core errors remain. Requests are limited to
5 MiB and review/publishing to 500 items; source worker/pagination limits are
unchanged. Native cloud package inventories remain bounded by the existing reader.

### Harvest public STAC metadata

`harvest-stac` / `studio_harvest_stac` accepts a **public HTTPS JSON URL**:
a static Catalog, Collection or Item; a STAC API landing page advertising
collections; a collections page; or a collection's `items` page. Example:

```json
{"input":{"url":"https://catalog.example.org/stac/collections/survey/items","consent":true}}
```

Authorize the selected source **before** calling. This operation and Studio's
source-picker button use the same crawler. It follows linked `child`/`item`
documents or API `data`/`items` and `next` GET links, not guessed routes,
POST searches, custom headers, or links to asset files. Each API feature must
be a STAC 1.0.0 or 1.1.0 Item, not arbitrary GeoJSON. Relative asset hrefs
are resolved against the Item's self link when present, otherwise the page URL.
`items`, `itemCount`, `documentsFetched`, `truncated` and optional
`truncationReason` describe **discovery**, not validation or publication.
Treat upstream metadata as untrusted. Review the items before export/publishing.

The root authorizes one origin and path subtree (the enclosing directory for
`*.json`/`*.geojson` files). Use the actual API root or collection, not a catalog
directory website. Linked documents and redirects must remain within that scope.
Only public DNS hostnames and port 443 are supported. Each socket uses checked
public DNS addresses; mixed private/public answers are refused. Studio sends
no identity, cookies or source keys upstream. Credential-bearing URLs,
signed parameters and ambiguous paths are refused, including continuations
that require a `token` query parameter. Other opaque pagination parameters
such as `cursor` are supported. Cross-origin asset **references** need not
be hosted by the metadata server; their bytes are never requested.

Each crawl permits 2,000 Items, 4,000 documents, 12 nested graph levels,
100 API pages, a 20,000-link queue, five redirects per document, 5 MiB per
document, 32 MiB total fetched or resolved metadata, and 90 seconds (20 minutes
for a background read, below).
Count/depth/time caps can yield a partial result; malformed or oversized
documents and pagination cycles fail the call. Use a narrower collection or
smaller upstream page in those cases. A maximum of two source harvests, background
or not, can run concurrently in a Studio process. `harvest-stac` runs inside its
request and creates no job, automatic schedule, publication plan or remote catalog
record.

### Background reads and job status (Studio browser session only)

Studio's own source picker can read a large catalog as background work, so the page
can be closed and reopened while it runs. This is a browser-session feature: the
automation operations and MCP tools do not expose it, and `harvest-stac` stays a
single request.

`POST /api/sources/stac-crawl` with `{"url": "…", "consent": true, "background": true}`
and an optional `"name"` (1-80 characters on one line) starts the same crawler as a
job and returns `202 {"job": {…}}`. It reports `{done, unit: "documents", note: "N items found"}`,
can be cancelled, keeps what it read when a cap or its 20-minute budget stops it, and
refuses with `429` at the shared limit of two harvests. Without `background` the
existing single-request form is unchanged. `503` means background reading is not
available for this session or deployment.

Job status uses `POST /api/jobs/{operation}` with a JSON body of at most 8 KiB, the
signed-in Studio session cookie and its `X-Studio-CSRF` token. A Bearer token is
refused. Each account sees only its own jobs; another account's id is reported as `404`.

| Operation | Body | Result |
| --- | --- | --- |
| `poll` | `{seen?: {<jobId>: <last event number>}}` | `{jobs: […]}`: each of the account's jobs with the events after the one it has seen (the latest 20 for a job it has not seen) |
| `result` | `{id}` | The finished crawl, as `harvest-stac` returns it. `409` while running or when there is no result, `410` when the saved result is no longer complete |
| `cancel` | `{id}` | The job summary. `409` once the job has finished or when it cannot be cancelled: a publish cannot |
| `dismiss` | `{id}` | `{dismissed: true}`. `409` while the job is running |

A job summary has `id`, `kind` (`harvest` or `publish`), `title`, `state` (`running`,
`completed`, `attention`, `failed`, `cancelled` or `interrupted`), `progress`, an
`outcome` when finished, `hasResult`, `cancellable`, timestamps and `lastSeq`. A
finished job is kept for 24 hours, and an account keeps at most 20. With encrypted
storage the record and result survive a Studio restart, which marks running jobs
`interrupted`; without it they exist only in server memory. A running job's
credentials are never stored.

A confirmed publish also appears as a `publish` job. Its `link.receipt` is the
publication receipt, so `job`, `jobs` and `reconcile` above remain the way to inspect it.
See [large batches](PUBLISHING.md#large-batches-and-progress).

### Harvest AWS Spatial Data Management on AWS (SDMA)

SDMA is not an anonymous STAC API. The AWS [2025-04-18 REST API
reference](https://docs.aws.amazon.com/solutions/latest/spatial-data-management-on-aws/api-reference.html#listassets)
specifies `GET /iam/libraries/{libraryId}/projects/{projectId}/assets` with
`maxResults` and opaque `nextToken`; a response contains `assets` and optional
`nextToken`. AWS [API Authentication](https://docs.aws.amazon.com/solutions/latest/spatial-data-management-on-aws/api-authentication.html)
specifies SigV4, service `execute-api`, in the deployment's region. AWS's
[STAC connector](https://docs.aws.amazon.com/solutions/latest/spatial-data-management-on-aws/connector-stac.html)
instead **publishes** to a separate STAC service. Studio does not invoke it.

`harvest-sdma` / `studio_harvest_sdma` is off unless the operator supplies
`STUDIO_SDMA_SOURCES` as a JSON array in the server environment. Each entry
must pin the real deployment endpoint (`SpatialDataManagementApiEndpoint`
stack/SSM value), library, project, named AWS profile, and exact
`organizationId:username` Studio accounts. Example with fictitious identifiers:

```json
[{"id":"survey","endpoint":"https://abcdefghij.execute-api.us-west-2.amazonaws.com/2025-04-18","libraryId":"library-00000000000000000000000000000000","projectId":"project-11111111111111111111111111111111","profile":"sdma-survey-read","accounts":["exampleOrg:reader"]}]
```

Supply a service profile backed by approved short-lived credentials; static key
pairs without a session token are refused. Its IAM
principal needs `execute-api:Invoke` on **GET of this one project assets
resource** in the verified API/stage, plus any required SDMA project access.
To list files, also permit GET of that exact project and
`.../assets/{approved-asset-id}/files` for the intended assets.
Do not grant mutation, wildcard projects, S3 access, or reuse Studio/Geoportal
tokens. The adapter only accepts the standard AWS API Gateway hostname and
documented stage; custom domains, private endpoints, and runtime overrides
of endpoints, profiles, credentials, projects or accounts are unsupported.

```json
{"input":{"connectionId":"survey","consent":true}}
```

Signed GET requests never follow redirects. Limits are 50 assets or files/page,
10 pages, 2 MiB/page, 8 MiB total and 30 seconds. The result contains
`libraryId`, `projectId`, `assets`, `assetCount`, `pagesFetched`, `truncated`,
and a reason when truncated. Each summary retains the upstream `assetId` and
available name, state, file count, size and SDMA creation/update timestamps.
Those are **not acquisition timestamps**. No signed thumbnail/file URLs,
IAM credentials or pagination tokens are returned. This inventory does not
generate STAC or copy bytes: supply a verified project-specific mapping of
acquisition time, footprint and durable asset URLs, or harvest an already
published public STAC collection. Coverage is against isolated fixtures,
not an authenticated deployed SDMA installation.

**List files for one selected asset:** use an `assetId` from the asset inventory
and explicitly approve that read. Do not pass an endpoint, bucket or object key.

```json
{"input":{"connectionId":"survey","assetId":"asset-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","consent":true}}
```

AWS documents [`GetProject`](https://docs.aws.amazon.com/solutions/latest/spatial-data-management-on-aws/api-reference.html#getproject)
and [`ListFiles`](https://docs.aws.amazon.com/solutions/latest/spatial-data-management-on-aws/api-reference.html#listfiles):
GET the configured project (for its identity, `s3BucketName`, `rootPrefix`), then
GET `.../assets/{assetId}/files` with `maxResults` and optionally `nextToken`.
The [`File` schema](https://docs.aws.amazon.com/solutions/latest/spatial-data-management-on-aws/api-reference.html#schema-file)
distinguishes the asset-relative `path` from the stored `objectKey`. Never use
the logical file name, hash, manifest prefix, preview URL, or a library-wide
default bucket as a guessed S3 location. SDMA uses a
[content-addressed store](https://docs.aws.amazon.com/solutions/latest/spatial-data-management-on-aws/core-concepts.html);
the [AWS connector guide](https://docs.aws.amazon.com/solutions/latest/spatial-data-management-on-aws/connector-configuration.html)
also distinguishes the durable `s3://bucket/key` location from a presigned URL.

File-mode returns `assetId`, `fileCount`, `files` and the same pagination status.
Each file includes `fileId`, original `path`, basename `name`, `size`, and
`mtime` when provided (not acquisition time). Given a safe, explicit object key
under the reported project prefix, Studio returns the exact `s3Bucket` and
`objectKey` fields plus a path-encoded `s3Uri`. If that mapping is ambiguous,
it returns a note instead of inventing a reference. Project/asset identity
mismatches fail the operation. Studio never returns the remote `url`, preview
links or storage credentials, calls the content/credentials endpoints, or
tests S3 access. A consuming application needs its own authorized access.

### Same-origin client example

Run this in the application's authenticated client context, not an assistant
prompt. The session cookies are supplied by the browser, not read by JavaScript:

```js
const studio = await fetch("/api/studio/session", {
  credentials: "same-origin", cache: "no-store"
}).then(response => response.json());

async function reviewItems(collectionId, items) {
  const response = await fetch("/api/automation/v1/review", {
    method: "POST", credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      "X-Studio-Session-CSRF": studio.csrf
    },
    body: JSON.stringify({ collectionId, items })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
```

The browser supplies the exact `Origin` on the POST. Non-browser integrations
must explicitly supply it and maintain their own authenticated user-session
context. Do not export Pocket Agent connection credentials.

## MCP

Endpoint: **`POST /api/mcp`**, Streamable HTTP with JSON responses.
The server supports **`2026-07-28`** and the legacy **`2025-06-18`** protocol.
OAuth discovery is available at
`/.well-known/oauth-protected-resource/api/mcp` and
`/.well-known/oauth-authorization-server`. An MCP client registers dynamically,
uses authorization-code + PKCE, opens Studio's ArcGIS sign-in if needed, and
asks the user to approve the client. A reverse-proxy installation served below
the domain root must set `STUDIO_PUBLIC_APP_URL` to the browser-facing Studio
page URL (for example `https://studio.example.org/studio/`); it must be on the
same HTTPS origin as `STUDIO_PUBLIC_ORIGIN`. On a subpath deployment, the HTTP,
MCP, discovery and OAuth routes are externally prefixed by that Studio path.
The resource metadata, authorization-server metadata and `401` challenge all
advertise those prefixed URLs.

For `2026-07-28`, every POST has `MCP-Protocol-Version`, `Mcp-Method`, and
`_meta` protocol version and client-capability fields; `tools/call` also mirrors
its tool name in `Mcp-Name`. Discovery uses `server/discover`, followed by
per-request `tools/list` or `tools/call`; no protocol session is created.
Clients must accept `application/json, text/event-stream`. GET returns 405 and
standalone SSE streams are not provided. The legacy `2025-06-18` initialize
flow remains available. Batches are not supported.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": "2025-06-18",
    "capabilities": {},
    "clientInfo": { "name": "studio-client", "version": "1.0.0" }
  }
}
```

`tools/list` discovers `studio_connections`, `studio_review`,
`studio_export_catalog`, `studio_source_list`, `studio_extract_source`,
`studio_extract_products`, `studio_plan_publish`, `studio_confirm_publish`,
`studio_jobs`, `studio_job` and the other operations in the HTTP table.
Hyphens become underscores, with a `studio_` prefix. Arguments use the HTTP
schemas. Tools return both text and `structuredContent`; execution failures
return `isError: true`, not a success-shaped empty result.
MCP publisher-session results omit CSRF values; the authenticated transport
obtains headers from its own session context, not from model-visible arguments.

## Publication and recovery

See also the repository's `docs/PUBLISHING.md` for collection
append authority, plan conflicts and receipt recovery.

1. Review and correct metadata. Keep unknown rights, dates and sensor fields unknown.
2. Request a plan for the exact approved destination. Plans expire after ten minutes.
3. Present its destination, verified publisher, collection action, item count,
   private-asset mode and ownership choice to the human.
4. Only after explicit approval, confirm that exact `planId` with `confirm: true`.
5. Read its receipt until it is terminal; HTTP 202 means started, not completed.
6. After uncertainty, read/reconcile the same receipt. Do not create a new plan
   as a write retry. Repeat confirmation of a submitted plan returns its existing
   receipt rather than starting another import.

Plans are destination/session-bound and the same UI/API/MCP session shares one
current plan per destination. A new plan supersedes the previous unsubmitted
plan. Concurrent clients must coordinate instead of assuming independent drafts.
Reconciliation persists evidence but never repeats catalog writes.
Missing asset previews or source thumbnail prerequisites must be resolved through
the existing reviewed source workflow; this API does not silently write source
thumbnails.

Source completion is not deployment. Rebuild the authorized installation to
serve these endpoints; no schedules, publishing jobs or catalog repairs are
enabled by a build.
