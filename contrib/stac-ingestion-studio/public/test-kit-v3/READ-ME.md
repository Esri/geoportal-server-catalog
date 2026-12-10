# STAC Ingestion Studio: UI acceptance tests

Use an authorized Studio installation. The printable guide is included as guide.pdf.

The TIFFs in this ZIP are synthetic edge cases. Real aerial data is in the separate aerial-test-v1.zip download.
Look for aerial-test-v1.zip at the root of your Studio installation.
Neither pack demonstrates authenticated cloud/NAS access or authorizes Geoportal publication.
Use a dedicated test profile. Remove drafts using Review & publish, not developer tools.

## A. Connect and browse a test source
Start: Use a dedicated test profile and a signed-in Studio test account.
Files: 01-imagery, 02-folder

1. Ask the test deployment operator to mount an approved server folder or provide an approved test cloud source. Use the supplied synthetic TIFFs and an authorized hosted asset mapping.
2. In Sources, choose the matching source type and connect. In Choose imagery, open the folder tree, select files, and choose Create STAC.
3. Review the bounds, IDs and asset links. If the synthetic imagery has no embedded time, enter 2024-06-08T10:46:31Z as the test acquisition time.

Expected: Only selected files become review drafts. Folder paths and hosted asset links are preserved.
Note: Reading a source does not upload, host or publish data. Device source registration is retired.

## B. Try the built-in sample
Start: An empty collection; no files or Geoportal account needed.
Files: None

1. In Review & publish, expand Other ways to add items and choose Load sample batch.
2. Complete the missing acquisition time using 2024-06-08T10:46:31Z. Inspect Collection JSON and Items JSON under JSON preview.
3. Acknowledge the metadata and links, then download the catalog ZIP.

Expected: Two sample items are reviewed, a sample warning is visible, and no publication occurs.
Note: Sample image URLs are illustrative.

## C. Import an existing item or batch
Start: An empty review workspace.
Files: 04-stac/valid-item.json, 04-stac/valid-batch.json

1. In Review & publish, expand Other ways to add items, and import valid-item.json using the file control.
2. Enter a collection ID and open JSON preview. Compare the triangle, custom property and overview asset to the fixture.
3. Save, reload, and resume review from Sources. Repeat with valid-batch.json.

Expected: Imported geometry, properties and secondary asset survive. Save and reload preserve the draft.
Note: The signed-out Geoportal state does not prevent a portable catalog export.

## D. Recover from invalid input
Start: Keep at least one draft in the workspace.
Files: 05-invalid

1. Use the same file control to import a broken JSON file. Then try an invalid ring, unsupported version or fake signed asset URL.
2. Confirm each failure is identified and the existing batch remains. Try the corrupt GeoTIFF separately.
3. Remove a draft, then use Undo last removal.

Expected: No invalid draft is appended. The warning is visible, and undo restores only the selected draft.
Note: The fake signature is intentionally invalid; never use real credentials in fixtures.

## E. Exercise documented limits
Start: An empty review workspace.
Files: 07-limits/batch-20.json, 07-limits/batch-21.json, 07-limits/over-5mb.json

1. Import batch-20.json and then batch-21.json. Confirm both batches are accepted.
2. Try over-5mb.json. Check that the size error does not remove existing drafts.

Expected: The former 20-item limit does not reject batch-21.json; the 5 MiB input guard rejects the oversized file.
Note: Use a new workspace before re-running scenarios that require an empty batch.

## F. Verify the publishing boundary
Start: Use an approved Geoportal test connection and a valid non-sample draft.
Files: None

1. Use Connections to select a Geoportal and verify the account. Return to Review & publish and choose Publish to STAC.
2. Confirm the application shows the destination, publishing identity, collection, count and exposure warning. If thumbnails must be written to source storage, check that publishing is disabled until separate consent is given.
3. Edit the draft without clicking the final button. Verify that another review is required.

Expected: Planning and changing the draft do not submit an import or write thumbnails to storage.
Note: Real publication is intentionally outside this acceptance case.
