# Manual test plan — Studio UI

Target: an authorized Studio test installation, selected by the tester.

Use a dedicated test profile and test account. Run on desktop and phone.
For the separate read-only API/MCP check, set `STUDIO_TEST_URL` in the notebook
kernel and follow [studio_manual_test.ipynb](studio_manual_test.ipynb).

1. Open the URL, sign in.
2. Click "Open API and MCP explorer" → a **new tab** opens to
   `/api-explorer.html`. No popup/dialog appears in the Studio tab. ✅/❌
3. In the new tab, confirm Swagger UI loads and the metadata values (Base
   URL, Schema, MCP endpoint, OAuth URLs) are filled in, not blank. ✅/❌
4. Back in the Studio tab, go to the source step and open the **Source**
   dropdown. Confirm "Public static STAC catalog" is one of the items in it
   (not a separate block above/below). ✅/❌
5. Select it, confirm the right fields appear, then switch to another
   source and back — no leftover static-STAC UI stays visible. ✅/❌
6. Run one normal ingestion through to review/export using a source you
   already trust, to confirm nothing else broke. ✅/❌
7. In **Review & publish**, open **Other ways to add items**. Import a
   synthetic STAC Item, confirm focus moves to metadata review, and inspect
   **JSON preview**. Download the ZIP and confirm nothing was published.
8. With a verified test Geoportal account, choose **Publish to STAC**.
   Confirm the destination, account and item count are visible and the
   confirmation button is disabled if source thumbnail writes require separate
   consent. Select **Cancel** and verify focus returns to **Publish to STAC**
   without changing the draft. Do not confirm a real publication here.

Notes: _____________________________________________

## Automatic updates (server-side, no Lambda needed)

Tests Studio's built-in auto-ingestion: connect a cloud source once, Studio
then polls it on its own and publishes new files automatically — even with
your browser closed. Only Azure Blob / S3 sources support this (the public
static STAC catalog source does not — it's a one-time crawl).
Run this section only with separate approval for the test storage location,
destination, recurring publication and cleanup.

1. Go to Sources, connect an Azure Blob (or S3) container you already use
   for testing. ✅/❌
2. Browse into it, select the folder/files you want tracked, and click
   **"Keep collection updated"** (next to "Create STAC"). ✅/❌
3. A dialog opens pre-filled with a name, collection ID, and description.
   Set the check interval (hourly/6h/daily/weekly), confirm the publisher
   account shown is correct, check the consent box, and click
   **"Start automatic updates"**. ✅/❌
4. Go to "Your sources" → expand **"Automatic updates"**. Your new entry
   appears with status `enabled`, `credentialReady: true`. ✅/❌
5. Add/change a test file in that Blob/S3 location, then click **"Refresh
   activity"**. Within one interval you should see `lastScan` update and,
   after the file "settles", a `lastReceipt` with a published item. ✅/❌
6. Confirm the published item shows up in Geoportal search under the new
   collection. ✅/❌
7. Click **Pause** on the entry — confirm it stops scanning on the next
   refresh, and that pausing doesn't delete anything already published. ✅/❌

Notes: _____________________________________________
