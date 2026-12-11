import { test, expect, openStudioSection, type Page } from "./fixtures.ts";
import { fakeJobs, type CatalogPlan, type FakeJob } from "./jobs.ts";
import { expectNoPanelOverflow } from "./layout.ts";

const catalog = "https://catalog.example.test/stac/collections/survey/items";
const title = 'Read STAC catalog "catalog.example.test"';
const item = (id: string) => ({
  type: "Feature", stac_version: "1.1.0", id, geometry: null, links: [],
  properties: { title: `Survey ${id}`, datetime: "2025-01-03T00:00:00Z" },
  assets: { data: { href: `https://assets.example.test/${id}.tif` } }
});
const crawlResult = (items: unknown[], documents = 5) => ({ itemCount: items.length, documentsFetched: documents, truncated: false, items });

const card = (page: Page, text = title) => page.locator("#background-jobs li").filter({ hasText: text });
const backgroundLines = (page: Page) =>
  page.locator("#activity-log-list li").filter({ has: page.locator(".activity-area", { hasText: "Background" }) });

async function startRead(page: Page, url = catalog) {
  if (!await page.locator("#stac-source-url input").isVisible()) {
    await page.locator("#source-kind").click();
    await page.locator('#source-kind calcite-combobox-item[value="stac"]').click();
  }
  await page.locator("#stac-source-url input").fill(url);
  await page.locator("#stac-source-discover").click();
}

/** A read the page stopped waiting for: it is still running on the server and has been handed over to the Log. */
async function releasedRead(page: Page, plan: CatalogPlan) {
  await page.clock.install();
  const jobs = await fakeJobs(page);
  await jobs.crawls(() => plan, { hold: true });
  await page.goto("/");
  await startRead(page);
  await expect.poll(() => jobs.jobs.size).toBe(1);
  const job = [...jobs.jobs.values()][0] as FakeJob;
  // The first poll is sent right after the page starts waiting, so the wait that fastForward ends is already running.
  await expect.poll(() => jobs.calls.poll).toBeGreaterThan(0);
  await page.clock.fastForward(21000);
  await expect(page.locator("#workspace-message-text")).toContainText("Still reading in the background");
  return { jobs, job };
}

// The page checks every few seconds while work is running; waiting for it keeps these tests free of fixed sleeps.
const poll = { timeout: 15000 };

test("a small catalog is read while the page waits and leaves no background work behind", async ({ page }) => {
  const jobs = await fakeJobs(page);
  await jobs.crawls(() => ({ items: [item("a"), item("b")], documents: 3 }));
  await page.goto("/");
  await startRead(page);
  await expect(page.locator("#item-title input")).toHaveValue("Survey a");
  expect(jobs.calls.crawl).toEqual([{ url: catalog, consent: true, background: true, name: "catalog.example.test" }]);
  expect(jobs.calls.result).toHaveLength(1);
  await expect.poll(() => jobs.calls.dismiss).toHaveLength(1);
  expect(jobs.jobs.size).toBe(0);
  await openStudioSection(page, "Log");
  await expect(page.locator("#background-work")).toBeHidden();
  await expect(backgroundLines(page)).toHaveCount(0);
  await expect(page.locator("#activity-log-list li").filter({ hasText: "2 item(s) discovered" })).toHaveCount(1);
});

test("a large catalog carries on in the background, reports to the Log and is reviewed from there", async ({ page }) => {
  const { jobs, job } = await releasedRead(page, { items: [item("a"), item("b"), item("c")], documents: 12 });
  await expect(page.locator("#stac-source-url input")).toHaveValue(catalog);

  job.progress = { done: 12, unit: "documents", note: "340 items found" };
  jobs.note(job, "12 documents read, 340 items found");
  await openStudioSection(page, "Log");
  const work = card(page);
  await expect(work).toHaveAttribute("data-state", "running");
  await expect(work.locator(".job-detail")).toHaveText("12 documents · 340 items found", poll);
  await expect(work.getByRole("progressbar", { name: `${title} progress` })).toBeVisible();
  await expect(backgroundLines(page).filter({ hasText: "12 documents read, 340 items found" })).toHaveCount(1);
  await expect(work.getByRole("button", { name: `Cancel: ${title}` })).toBeVisible();
  await expect(work.getByRole("button", { name: `Review results: ${title}` })).toHaveCount(0);

  jobs.release();
  await expect(work).toHaveAttribute("data-state", "completed", poll);
  await expect(work.locator(".job-detail")).toHaveText("Found 3 item(s) in 12 document(s).");
  await expect(work.getByRole("progressbar")).toHaveCount(0);
  await expect(page.locator("#workspace-message-text")).toContainText("Found 3 item(s) in 12 document(s). Open the menu, then Log, to review the items.");
  await expect(page.locator("#workspace-message")).toHaveAttribute("kind", "success");
  await expect(work.getByRole("button", { name: `Cancel: ${title}` })).toHaveCount(0);

  await work.getByRole("button", { name: `Review results: ${title}` }).click();
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await expect(page.locator("#item-title input")).toHaveValue("Survey a");
  await expect(page.locator("#batch-count")).toHaveText("3");
  expect(jobs.calls.result).toEqual([job.id]);
  await expect.poll(() => jobs.calls.dismiss).toEqual([job.id]);
  await page.locator("#workspace-sources").click();
  await expect(page.locator("#source-library")).toContainText("catalog.example.test");
  await expect(page.locator("#source-library")).toContainText("STAC catalog or API · 3 item(s) in review");
  await openStudioSection(page, "Log");
  await expect(page.locator("#background-work")).toBeHidden();
});

test("a reload picks the work up again without repeating what the Log already has", async ({ page }) => {
  const jobs = await fakeJobs(page);
  const job = jobs.add({ kind: "harvest", title, cancellable: true, meta: { url: catalog, name: "catalog.example.test" } });
  jobs.note(job, "Reading the catalog…");
  jobs.note(job, "4 documents read");
  await page.goto("/");
  await openStudioSection(page, "Log");
  await expect(backgroundLines(page)).toHaveCount(2);
  await expect(card(page)).toBeVisible();

  await page.reload();
  await openStudioSection(page, "Log");
  await expect(card(page)).toBeVisible();
  await expect(backgroundLines(page)).toHaveCount(2);

  jobs.note(job, "9 documents read");
  await expect(backgroundLines(page)).toHaveCount(3, poll);
  await expect(backgroundLines(page).first()).toContainText("9 documents read");

  jobs.finish(job, "completed", "Found 3 item(s) in 9 document(s).", crawlResult([item("a"), item("b"), item("c")], 9));
  await expect(card(page)).toHaveAttribute("data-state", "completed", poll);
  await expect(backgroundLines(page)).toHaveCount(4);
});

test("work that finished while Studio was closed is one line in a fresh tab, not its whole history", async ({ page }) => {
  const jobs = await fakeJobs(page);
  const job = jobs.add({ kind: "harvest", title, cancellable: true, meta: { url: catalog, name: "catalog.example.test" } });
  for (const message of ["Reading the catalog…", "4 documents read", "9 documents read"]) jobs.note(job, message);
  jobs.finish(job, "completed", "Found 3 item(s) in 9 document(s).", crawlResult([item("a"), item("b"), item("c")], 9));
  await page.goto("/");
  await openStudioSection(page, "Log");
  await expect(backgroundLines(page)).toHaveCount(1);
  await expect(backgroundLines(page).first()).toContainText("Found 3 item(s) in 9 document(s).");
  await expect(card(page)).toHaveAttribute("data-state", "completed");
  await expect(card(page).getByRole("button", { name: `Review results: ${title}` })).toBeVisible();
});

test("a running read can be cancelled from the Log", async ({ page }) => {
  const jobs = await fakeJobs(page);
  const job = jobs.add({ kind: "harvest", title, cancellable: true, meta: { url: catalog, name: "catalog.example.test" } });
  jobs.note(job, "Reading the catalog…");
  await page.goto("/");
  await openStudioSection(page, "Log");
  await card(page).getByRole("button", { name: `Cancel: ${title}` }).click();
  await expect(card(page)).toHaveAttribute("data-state", "cancelled");
  expect(jobs.calls.cancel).toEqual([job.id]);
  await expect(card(page).locator(".job-detail")).toHaveText("Cancelled.");
  await expect(card(page).getByRole("button", { name: `Cancel: ${title}` })).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: `Review results: ${title}` })).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: `Dismiss: ${title}` })).toBeVisible();
  await expect(page.locator("#workspace-message")).toBeHidden();
});

test("finished work is dismissed one card at a time", async ({ page }) => {
  const jobs = await fakeJobs(page);
  const first = jobs.add({ kind: "harvest", title: 'Read STAC catalog "first"', meta: { url: "https://first.example.test/" } });
  jobs.finish(first, "failed", "The catalog could not be read: the provider answered HTTP 500.");
  const second = jobs.add({ kind: "harvest", title: 'Read STAC catalog "second"', meta: { url: "https://second.example.test/" } });
  jobs.finish(second, "cancelled", "Cancelled.");
  await page.goto("/");
  await openStudioSection(page, "Log");
  await expect(page.locator("#background-jobs li")).toHaveCount(2);
  await page.getByRole("button", { name: 'Dismiss: Read STAC catalog "first"' }).click();
  await expect(page.locator("#background-jobs li")).toHaveCount(1);
  await expect(card(page, "second")).toBeVisible();
  expect(jobs.calls.dismiss).toEqual([first.id]);
  await page.getByRole("button", { name: 'Dismiss: Read STAC catalog "second"' }).click();
  await expect(page.locator("#background-work")).toBeHidden();
  expect(jobs.calls.dismiss).toEqual([first.id, second.id]);
});

test("a cancel the server refuses is explained next to the card and can be tried again", async ({ page }) => {
  const jobs = await fakeJobs(page);
  const job = jobs.add({ kind: "harvest", title, cancellable: true, meta: { url: catalog, name: "catalog.example.test" } });
  jobs.note(job, "Reading the catalog…");
  let refusals = 1;
  await page.route("**/api/jobs/cancel", route => refusals-- > 0
    ? route.fulfill({ status: 409, json: { error: "That background job cannot be cancelled." } })
    : route.fallback());
  await page.goto("/");
  await openStudioSection(page, "Log");
  const cancel = card(page).getByRole("button", { name: `Cancel: ${title}` });
  await cancel.click();
  await expect(page.locator("#background-work-status")).toHaveText("That background job cannot be cancelled.");
  await expect(cancel).toBeEnabled();
  await expect(card(page)).toHaveAttribute("data-state", "running");
  expect(jobs.calls.cancel).toEqual([]);
  await cancel.click();
  await expect(card(page)).toHaveAttribute("data-state", "cancelled");
  await expect(page.locator("#background-work-status")).toHaveText("");
  expect(jobs.calls.cancel).toEqual([job.id]);
});

test("a background read that fails says so in the page and keeps its card until it is dismissed", async ({ page }) => {
  const { jobs } = await releasedRead(page, { fail: "The catalog could not be read: the provider answered HTTP 500." });
  jobs.release();
  await expect(page.locator("#workspace-message-text")).toContainText(`${title}: The catalog could not be read: the provider answered HTTP 500.`, poll);
  await expect(page.locator("#workspace-message")).toHaveAttribute("kind", "warning");
  await openStudioSection(page, "Log");
  await expect(card(page)).toHaveAttribute("data-state", "failed");
  await expect(card(page).locator(".job-detail")).toHaveText("The catalog could not be read: the provider answered HTTP 500.");
  await expect(card(page).getByRole("button", { name: `Review results: ${title}` })).toHaveCount(0);
  await expect(backgroundLines(page).first()).toHaveAttribute("data-level", "error");
  await card(page).getByRole("button", { name: `Dismiss: ${title}` }).click();
  await expect(page.locator("#background-work")).toBeHidden();
});

test("results that can no longer be fetched are explained and the work stays in the Log", async ({ page }) => {
  const jobs = await fakeJobs(page);
  const job = jobs.add({ kind: "harvest", title, meta: { url: catalog, name: "catalog.example.test" } });
  jobs.finish(job, "completed", "Found 1 item(s) in 1 document(s).", crawlResult([item("a")], 1));
  await page.goto("/");
  await openStudioSection(page, "Log");
  const review = card(page).getByRole("button", { name: `Review results: ${title}` });
  await expect(review).toBeVisible();
  job.result = undefined;
  await review.click();
  await expect(page.locator("#workspace-message-text")).toContainText("That background job has no result to read.");
  await expect(page.locator("#workspace-message")).toHaveAttribute("kind", "warning");
  await expect(page.locator("#batch-count")).toHaveText("0");
  expect(jobs.calls.dismiss).toEqual([]);
  await openStudioSection(page, "Log");
  await expect(card(page)).toBeVisible();
});

test("reviewing a finished read of a catalog that is already a source adds only what is missing", async ({ page }) => {
  const jobs = await fakeJobs(page);
  await jobs.crawls(() => ({ items: [item("one")] }));
  await page.goto("/");
  await startRead(page);
  await expect(page.locator("#batch-count")).toHaveText("1");
  const later = jobs.add({ kind: "harvest", title, meta: { url: catalog, name: "catalog.example.test" } });
  jobs.finish(later, "completed", "Found 2 item(s) in 4 document(s).", crawlResult([item("one"), item("two")], 4));
  await openStudioSection(page, "Log");
  await card(page).getByRole("button", { name: `Review results: ${title}` }).click({ timeout: 15000 });
  await expect(page.locator("#review-run-add-note")).toContainText("adds only 1 missing");
  await page.locator("#review-run-add").click();
  await expect(page.locator("#extraction-result-text")).toContainText("1 new item(s) added (1 already in review stayed unchanged)");
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect.poll(() => jobs.calls.dismiss).toContain(later.id);
  await page.locator("#workspace-sources").click();
  await expect(page.locator("#source-library calcite-card")).toHaveCount(1);
});

test("the same catalog cannot be read twice while the first read is still running", async ({ page }) => {
  const jobs = await fakeJobs(page);
  await jobs.crawls(() => ({ items: [item("a")] }));
  const job = jobs.add({ kind: "harvest", title, cancellable: true, meta: { url: catalog, name: "catalog.example.test" } });
  jobs.note(job, "Reading the catalog…");
  await page.goto("/");
  await openStudioSection(page, "Log");
  await expect(card(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await startRead(page);
  await expect(page.locator("#workspace-message-text")).toContainText("That catalog is already being read in the background. Progress is in the Log.");
  expect(jobs.calls.crawl).toEqual([]);
  await expect(page.locator("#batch-count")).toHaveText("0");
});

test("a refused start is reported at once and nothing is left running", async ({ page }) => {
  const jobs = await fakeJobs(page);
  await jobs.crawls(() => ({ refuse: { status: 429, error: "Two source harvests are already running. Try again after one finishes." } }));
  await page.goto("/");
  await startRead(page);
  await expect(page.locator("#workspace-message-text")).toContainText("Two source harvests are already running. Try again after one finishes.");
  await expect(page.locator("#workspace-message")).toHaveAttribute("kind", "warning");
  expect(jobs.jobs.size).toBe(0);
  await openStudioSection(page, "Log");
  await expect(page.locator("#background-work")).toBeHidden();
});

test("an interrupted import points to the saved import history and says what to do when signed out", async ({ page }) => {
  const jobs = await fakeJobs(page);
  const job = jobs.add({ kind: "publish", title: "Publish 3 item(s) to survey", link: { receipt: "plan-1" } });
  jobs.finish(job, "interrupted", "Studio restarted while this import was running. Sign in to Geoportal and use Check result to confirm what was imported.");
  await page.goto("/");
  await openStudioSection(page, "Log");
  const work = card(page, "Publish 3 item(s) to survey");
  await expect(work).toHaveAttribute("data-state", "interrupted");
  await expect(work.locator(".job-state")).toHaveText("Interrupted");
  await expect(work.getByRole("button", { name: "Cancel: Publish 3 item(s) to survey" })).toHaveCount(0);
  await work.getByRole("button", { name: "Open import history: Publish 3 item(s) to survey" }).click();
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await expect(page.locator("#publisher-status")).toContainText("Sign in to Geoportal, then open the import history.");
  expect(jobs.calls.dismiss).toEqual([]);
});

test("running work comes first, only five cards show and the rest can be reached by dismissing", async ({ page }) => {
  const jobs = await fakeJobs(page);
  for (let day = 1; day <= 6; day++) {
    const done = jobs.add({ kind: "harvest", title: `Read STAC catalog "done-${day}"`, createdAt: new Date(Date.UTC(2026, 0, day)).toISOString(), meta: { url: `https://done${day}.example.test/` } });
    jobs.finish(done, "completed", `Found ${day} item(s) in 1 document(s).`);
  }
  const live = jobs.add({ kind: "harvest", title: 'Read STAC catalog "live"', createdAt: new Date(Date.UTC(2025, 0, 1)).toISOString(), cancellable: true, meta: { url: "https://live.example.test/" } });
  jobs.note(live, "Reading the catalog…");
  await page.goto("/");
  await openStudioSection(page, "Log");
  const rows = page.locator("#background-jobs li");
  await expect(rows).toHaveCount(5);
  await expect(rows.first()).toContainText('Read STAC catalog "live"');
  await expect(rows.nth(1)).toContainText('"done-6"');
  await expect(rows.nth(4)).toContainText('"done-3"');
  await expect(page.locator("#background-work-more")).toHaveText("2 more not shown. Dismiss finished work to see it.");
  await page.getByRole("button", { name: 'Dismiss: Read STAC catalog "done-6"' }).click();
  await expect(page.locator("#background-work-more")).toHaveText("1 more not shown. Dismiss finished work to see it.");
  await expect(rows.nth(4)).toContainText('"done-2"');
  await page.getByRole("button", { name: 'Dismiss: Read STAC catalog "done-5"' }).click();
  await expect(page.locator("#background-work-more")).toBeHidden();
  await expect(rows).toHaveCount(5);
});

test("a progress update does not take keyboard focus off the card's button", async ({ page }) => {
  const jobs = await fakeJobs(page);
  const job = jobs.add({ kind: "harvest", title, cancellable: true, meta: { url: catalog, name: "catalog.example.test" } });
  jobs.note(job, "Reading the catalog…");
  await page.goto("/");
  await openStudioSection(page, "Log");
  const cancel = card(page).getByRole("button", { name: `Cancel: ${title}` });
  await cancel.focus();
  await expect(cancel).toBeFocused();
  job.progress = { done: 5, unit: "documents" };
  jobs.note(job, "5 documents read");
  await expect(card(page).locator(".job-detail")).toHaveText("5 documents", poll);
  await expect(cancel).toBeFocused();
  job.progress = { done: 6, total: 20, unit: "documents" };
  await expect(card(page).locator(".job-detail")).toHaveText("6 of 20 documents", poll);
  await expect(card(page).getByRole("progressbar")).toHaveAttribute("max", "20");
  await expect(cancel).toBeFocused();
});

test("long titles and outcomes stay inside the Log on every screen size", async ({ page }, info) => {
  const jobs = await fakeJobs(page);
  const long = `Read STAC catalog "${"survey-archive-".repeat(8)}"`;
  const first = jobs.add({ kind: "harvest", title: long, meta: { url: "https://long.example.test/" } });
  jobs.finish(first, "failed", `The catalog could not be read: https://catalog.example.test/${"nested-collection/".repeat(12)}items answered HTTP 500.`);
  const second = jobs.add({ kind: "harvest", title, cancellable: true, meta: { url: catalog } });
  jobs.note(second, "Reading the catalog…");
  second.progress = { done: 1200, total: 4000, unit: "documents", note: `${"2,000 items found, ".repeat(5)}still going` };
  const third = jobs.add({ kind: "publish", title: "Publish 500 item(s) to survey", link: { receipt: "plan-9" } });
  jobs.finish(third, "attention", "Imported 498 of 500 items. Open the import history to review the two that need attention.");
  await page.goto("/");
  await openStudioSection(page, "Log");
  await expect(page.locator("#background-jobs li")).toHaveCount(3);
  const overflowing = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("#background-work, #background-jobs, #background-jobs li, #background-jobs .job-detail")]
    .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.id || node.className || node.localName));
  expect(overflowing).toEqual([]);
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("background-work.png"), animations: "disabled" });
});
