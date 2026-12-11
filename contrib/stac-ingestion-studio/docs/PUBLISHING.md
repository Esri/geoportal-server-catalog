# Publishing to a Geoportal collection

Set the **Collection ID** in Review and choose **Publish to STAC** once. If Geoportal asks you to sign in, Studio resumes the checks for that batch and destination. The approval dialog names the verified publisher, destination, collection, items and access policy. Cancel or press Escape to return to the draft without publishing. The ZIP download checkbox is not needed.

| Action | What Studio may write |
| --- | --- |
| Create | **Publish 2 items**, for example, creates the collection definition and submits those two items. |
| Complete a matching empty collection | New items only. The existing definition must match the reviewed batch and Geoportal must report zero items. |
| Append | If the collection exists, Studio checks permission and item conflicts, then asks **Append to existing collection?** The **Append** button shows the eligible item count. Only pressing it submits items. The existing definition is not changed. |
| Widen area and dates | If items fall outside the collection's area or dates, the approval offers **Widen &lt;collection&gt; to include N items**. Tick it and press **Append** once: Studio changes only the collection's area and date range, verifies that, then submits the items in the same publish. Without the tick the collection is never changed. See [below](#if-items-are-outside-the-collections-area-or-dates). |

Manual imports skip existing IDs by default. An **Overwrite** checkbox appears only for an item owned by the verified publisher in the selected collection. The server checks its reviewed version again before writing through Geoportal's owner-aware metadata API. It does not delete and recreate items, transfer ownership or overwrite a record in another collection. Geoportal does not offer an atomic version precondition on this API: avoid concurrent edits by external writers. Confirmed updates are checked against the reviewed metadata, access settings, search and metadata views.

A lookup failure is not proof of a duplicate or a free ID. Correct the item ID or check the selected destination. A rejected, changed or unverifiable item does not stop other eligible items. The result lists unresolved IDs and reasons; the downloaded receipt includes **every** item. An expired account, a collection-wide failure or a receipt-storage failure still stops dependent writes. **Check result (no writes)** never repeats an uncertain submission. Automatic ingestion remains create-only.

Changing draft metadata clears a failed pre-publication check for the old draft.
Run the check again before confirming. Editing does not clear a submitted import
result or change anything Geoportal already received.

Incomplete local drafts are listed before confirmation and stay in Review. They are not sent to Geoportal or included in its import receipt. The ZIP download still requires a fully valid collection.

For manual append, Studio checks the current Geoportal account at review and again after confirmation. A destination administrator may append; a publisher needs a finished manual Studio receipt confirming that Geoportal created the collection for that account, at that destination, and that its definition was verified and still matches. An item failure in that import does not invalidate confirmed collection creation. A publisher label, metadata `providers` or a client-supplied owner does not grant access. A publisher without such a receipt should ask the destination administrator. This restriction does not grant storage access or change Geoportal's access controls.

Append supports core STAC 1.0/1.1 collections with one WGS84 bounding box and one UTC time interval (open endpoints allowed). The items must fit both, have compatible license and providers, and not conflict with existing named collection assets. Studio refuses append when it cannot check collection constraints, including link-defined license terms, alternate extent reference systems, multiple extents, collection extensions, summaries and `item_assets`. Studio changes no other part of a collection's definition: use a different collection or ask its administrator. The one exception is widening its area and dates, below. Global item ID checks run again before each item POST. Other writers are outside Studio's locks; coordinate concurrent imports at the receiver.

## Large batches and progress

A confirmed publish runs on the Studio server, not in the page. **Studio menu → Log → Background work** lists it as *Publish N items to &lt;collection&gt;* with a progress bar and its steps: *Created the collection* or *Adding to the existing collection*, then *Processed X of N items*, then *Checking that every item is in the catalog*. You can close the tab or Studio and come back: the card and its outcome stay for 24 hours, and **Open import history** opens its receipt. A started publish cannot be cancelled, and each account can run one import at a time.

- One review or publish holds at most **500 items**. Reading a larger STAC catalog can return up to 2,000, and its Background work card says when the result is over 500 and must be narrowed before it can be imported.
- Studio allows each publish 6 seconds per item, between 10 and 30 minutes. It also stops when the Geoportal sign-in ends, which is at most 30 minutes after you signed in.
- A publish keeps its Geoportal sign-in in server memory only, so a Studio restart or an expired sign-in stops it. The card then shows **Interrupted**, **Failed** or **Needs attention**. Do not start the same batch again: sign in to Geoportal, open **Import history** and use **Check result (no writes)**.
- With encrypted storage on, the receipt is saved item by item as the batch advances. Without it, Studio rewrites the whole receipt after every item, so a very large batch takes noticeably longer.

## If items are outside the collection's area or dates

Append compares each item with the collection's current area and dates. An item outside either is skipped and listed under **Items that need attention**: *Item "…" is outside the existing collection extent or time interval. Skipped unless you widen the collection below or correct the item.* The other items are not affected.

When the collection can be widened, **Widen the collection's extent?** shows the largest change this approval can make before anything is written: the area (west, south, east, north) and the dates in UTC, each as current value → new value. Read them first. An item with a mistaken coordinate or year would stretch the collection for everyone who uses it; correct that item, or leave the box unticked, instead.

Ticking **Widen &lt;collection&gt; to include N items** and pressing **Append** is one approval, with no second review. Inside that one publish, Studio reads the collection's stored record from Geoportal, changes only its area and date range to cover the current extent plus the items it is about to publish (an open end stays open), writes it, and verifies the result by reading the collection back. Only then does it submit the items. The change shown is the most it can grow: an item that is not published after all, for example because its thumbnail could not be written, does not count towards the new extent. Items, license, providers, assets, links and everything else stay as they were. The tick applies to this approval only and starts unticked on every review. Geoportal has no version check for this update, so do not edit the same collection in Geoportal while you widen it.

An item of your own that already exists in the collection and lies outside its extent needs both its **Overwrite** box and the widening tick, because the replacement would be refused without the wider extent. The count on the button includes it only when both are on.

When Studio declines to widen, it changes nothing, still publishes the items that fit, and lists the others as *not published* with the reason in the result, the activity log and the receipt. It declines when:

- an automatic source maintains the collection, whichever account created that source;
- Geoportal does not give Studio the collection's stored record, or the account may not update the collection;
- the stored record differs from what Geoportal publishes, has a custom boundary, has no `providers` (Geoportal rejects such an update) or holds whole numbers too large to be written back exactly.

Studio refuses the whole publish, before writing anything, when the account may not append to the collection (see above), when the review is out of date, or when an import is running for this account or using the collection. Review the batch again.

An item whose area or dates Studio cannot read is never widened for; correct it. Neither is an item that would still be skipped for another reason, such as an ID that belongs to another item: its coordinates never count towards the new extent. Studio looks up item IDs when it reviews the batch, not again when it widens. Where widening is declined, ask a Geoportal administrator to widen the collection in Geoportal's Collections panel, or publish the items to a new collection.

If Geoportal's answer is lost or unclear, Studio does not write again. It reads the collection back and reports whether the new extent is visible. If it cannot confirm that, including when your sign-in expires right after the write, Studio submits no items, says the collection **may have been widened**, and the activity log does not record it as *not widened*. Check the collection in Geoportal before trying again. Studio saves the intended change (time, account and a fingerprint of the new definition) in the receipt before it writes, so a restart in the middle leaves a receipt that says the same. The outcome appears in the activity log with the old and new values. Studio also records the change on the collection's earlier import receipts, so the publisher who created the collection can still append after Studio widens it. A write that Geoportal refuses, because the sign-in expired or the account may not change the collection, leaves no such record.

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
