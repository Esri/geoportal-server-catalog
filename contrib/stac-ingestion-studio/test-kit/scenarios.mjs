export const kitVersion = "test-kit-v3";
export const assetBase = `https://studio.example.test/${kitVersion}/01-imagery`;
export const acquisition = "2024-06-08T10:46:31Z";
export const catalog = "https://example.org/uat-stac";

export const scenarios = [
  {
    id: "A", title: "Connect and browse a test source", start: "Use a dedicated test profile and a signed-in Studio test account.",
    files: ["01-imagery", "02-folder"],
    steps: [
      "Ask the test deployment operator to mount an approved server folder or provide an approved test cloud source. Use the supplied synthetic TIFFs and an authorized hosted asset mapping.",
      "In Sources, choose the matching source type and connect. In Choose imagery, open the folder tree, select files, and choose Create STAC.",
      `Review the bounds, IDs and asset links. If the synthetic imagery has no embedded time, enter ${acquisition} as the test acquisition time.`
    ],
    expected: "Only selected files become review drafts. Folder paths and hosted asset links are preserved.",
    note: "Reading a source does not upload, host or publish data. Device source registration is retired."
  },
  {
    id: "B", title: "Try the built-in sample", start: "An empty collection; no files or Geoportal account needed.",
    files: [],
    steps: [
      "In Review & publish, expand Other ways to add items and choose Load sample batch.",
      `Complete the missing acquisition time using ${acquisition}. Inspect Collection JSON and Items JSON under JSON preview.`,
      "Acknowledge the metadata and links, then download the catalog ZIP."
    ],
    expected: "Two sample items are reviewed, a sample warning is visible, and no publication occurs.",
    note: "Sample image URLs are illustrative."
  },
  {
    id: "C", title: "Import an existing item or batch", start: "An empty review workspace.",
    files: ["04-stac/valid-item.json", "04-stac/valid-batch.json"],
    steps: [
      "In Review & publish, expand Other ways to add items, and import valid-item.json using the file control.",
      "Enter a collection ID and open JSON preview. Compare the triangle, custom property and overview asset to the fixture.",
      "Save, reload, and resume review from Sources. Repeat with valid-batch.json."
    ],
    expected: "Imported geometry, properties and secondary asset survive. Save and reload preserve the draft.",
    note: "The signed-out Geoportal state does not prevent a portable catalog export."
  },
  {
    id: "D", title: "Recover from invalid input", start: "Keep at least one draft in the workspace.",
    files: ["05-invalid"],
    steps: [
      "Use the same file control to import a broken JSON file. Then try an invalid ring, unsupported version or fake signed asset URL.",
      "Confirm each failure is identified and the existing batch remains. Try the corrupt GeoTIFF separately.",
      "Remove a draft, then use Undo last removal."
    ],
    expected: "No invalid draft is appended. The warning is visible, and undo restores only the selected draft.",
    note: "The fake signature is intentionally invalid; never use real credentials in fixtures."
  },
  {
    id: "E", title: "Exercise documented limits", start: "An empty review workspace.",
    files: ["07-limits/batch-20.json", "07-limits/batch-21.json", "07-limits/over-5mb.json"],
    steps: [
      "Import batch-20.json and then batch-21.json. Confirm both batches are accepted.",
      "Try over-5mb.json. Check that the size error does not remove existing drafts."
    ],
    expected: "The former 20-item limit does not reject batch-21.json; the 5 MiB input guard rejects the oversized file.",
    note: "Use a new workspace before re-running scenarios that require an empty batch."
  },
  {
    id: "F", title: "Verify the publishing boundary", start: "Use an approved Geoportal test connection and a valid non-sample draft.",
    files: [],
    steps: [
      "Use Connections to select a Geoportal and verify the account. Return to Review & publish and choose Publish to STAC.",
      "Confirm the application shows the destination, publishing identity, collection, count and exposure warning. If thumbnails must be written to source storage, check that publishing is disabled until separate consent is given.",
      "Edit the draft without clicking the final button. Verify that another review is required."
    ],
    expected: "Planning and changing the draft do not submit an import or write thumbnails to storage.",
    note: "Real publication is intentionally outside this acceptance case."
  }
];
