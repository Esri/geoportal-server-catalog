# Publishing to a Geoportal collection

Set the **Collection ID** in Review and choose **Publish to STAC** once. If Geoportal asks you to sign in, Studio resumes the checks for that batch and destination. The approval dialog names the verified publisher, destination, collection, items and access policy. Cancel or press Escape to return to the draft without publishing. The ZIP download checkbox is not needed.

| Action | What Studio may write |
| --- | --- |
| Create | **Publish 2 items**, for example, creates the collection definition and submits those two items. |
| Complete a matching empty collection | New items only. The existing definition must match the reviewed batch and Geoportal must report zero items. |
| Append | If the collection exists, Studio checks permission and item conflicts, then asks **Append to existing collection?** The **Append** button shows the eligible item count. Only pressing it submits items. The existing definition is never changed. |

Manual imports skip existing IDs by default. An **Overwrite** checkbox appears only for an item owned by the verified publisher in the selected collection. The server checks its reviewed version again before writing through Geoportal's owner-aware metadata API. It does not delete and recreate items, transfer ownership or overwrite a record in another collection. Geoportal does not offer an atomic version precondition on this API: avoid concurrent edits by external writers. Confirmed updates are checked against the reviewed metadata, access settings, search and metadata views.

A lookup failure is not proof of a duplicate or a free ID. Correct the item ID or check the selected destination. A rejected, changed or unverifiable item does not stop other eligible items. The result lists unresolved IDs and reasons; the downloaded receipt includes **every** item. An expired account, a collection-wide failure or a receipt-storage failure still stops dependent writes. **Check result (no writes)** never repeats an uncertain submission. Automatic ingestion remains create-only.

Changing draft metadata clears a failed pre-publication check for the old draft.
Run the check again before confirming. Editing does not clear a submitted import
result or change anything Geoportal already received.

Incomplete local drafts are listed before confirmation and stay in Review. They are not sent to Geoportal or included in its import receipt. The ZIP download still requires a fully valid collection.

For manual append, Studio checks the current Geoportal account at review and again after confirmation. A destination administrator may append; a publisher needs a finished manual Studio receipt confirming that Geoportal created the collection for that account, at that destination, and that its definition was verified and still matches. An item failure in that import does not invalidate confirmed collection creation. A publisher label, metadata `providers` or a client-supplied owner does not grant access. A publisher without such a receipt should ask the destination administrator. This restriction does not grant storage access or change Geoportal's access controls.

Append supports core STAC 1.0/1.1 collections with one WGS84 bounding box and one UTC time interval (open endpoints allowed). The items must fit both, have compatible license and providers, and not conflict with existing named collection assets. Studio refuses append when it cannot check collection constraints, including link-defined license terms, alternate extent reference systems, multiple extents, collection extensions, summaries and `item_assets`. Use a different collection or ask its administrator rather than broadening its definition in Studio. Global item ID checks run again before each item POST. Other writers are outside Studio's locks; coordinate concurrent imports at the receiver.

## If private viewing cannot cover the batch

With **Private Geoportal viewing and downloads through Studio** on, the check stops (error code `private_viewing`) instead of publishing links Geoportal cannot show. The message says how many reviewed items link to files outside your connected Blob or S3 sources, such as items read from a public STAC catalog. Connect the missing container or bucket in **Sources**, or choose **Use original links**. That option turns private viewing off for the whole batch and checks it again; it never publishes, and you still confirm the new plan. The saved choice is restored after a reload only when the batch includes items read from your Blob or S3 sources.

## If a collection POST returns HTTP 500

A server error, an HTML response, or a lost connection **does not prove the collection was or was not created**. Studio saves write intent before submitting and stops before submitting items when creation was not confirmed. Do not retry the batch.

Studio publishes imagery asset references on each STAC Item, rather than
duplicating them under item-name keys in the Collection's `assets`. Those keys
can exceed the receiver's dynamic search-index field limit for a large batch,
causing collection creation to fail before any Items are sent. Collection extent,
rights and providers are retained; portable catalog downloads are unchanged.
Existing collections and their asset listings are not rewritten.

1. Keep the receipt ID and draft. Use **Check result (no writes)**, or open the saved import from **Import history** under the same Geoportal account and destination.
2. If no item submission began, the check reads only the collection by ID and shows the latest check result. **Import receipt and item results** retains the original error; the downloadable receipt also includes the check time and result. A matching definition means it was visible, not that Studio created it or imported any items.
3. If matching, inspect its membership and item IDs before reviewing a fresh plan. If it differs, is not visible, or cannot be read, ask the operator to check Geoportal's logs and backing index around the receipt time. An absent search result can reflect indexing delay; it is not permission to retry.

Neither checking nor opening a receipt resubmits a collection, items, ownership assignments or previews. If item submissions did begin, use the per-item stored/search/XML evidence in the receipt instead of treating the batch as new.

The AGE receiver's read-only logs confirmed its 1,000-field limit was exceeded for the
185-item attempts on December 9–10, 2026. Geoportal then returned an HTML 500
instead of the underlying index rejection. The Studio change prevents that
per-item Collection mapping growth; it does not raise receiver limits or repair
an earlier uncertain import. Check that receipt before reviewing a fresh plan.
