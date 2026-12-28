import { expect, test, type Page } from "@playwright/test";

const TRAIN = { dataset: "it", trip: "FR 9584", start: 1781065260, line: "FR 9584", routeId: 6273 };

async function open(page: Page, query: string): Promise<void> {
  await page.goto(`/?e2e=1${query}`);
  await expect(page.locator("#loading")).toHaveClass(/done/, { timeout: 120_000 });
  await expect(page.locator("#error")).toHaveClass(/\bhidden\b/);
}
const click = (page: Page, selector: string) =>
  page.locator(selector).evaluate((element: HTMLElement) => element.click());
const selected = (page: Page) => page.evaluate(() => window.__BERG_E2E__?.selectedDataset() ?? null);
const params = (url: string) => new URL(url).searchParams;

test("a shared train opens mid-journey, in a country not otherwise loaded, and can be shared on", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page, "&train=it/2026-06-10/FR+9584&t=2026-06-10T10:00:00Z");
  await expect(page.locator("#details .eyebrow")).toContainText("Spectating train", { timeout: 60_000 });
  await expect(page.locator("#details h2")).toHaveText("FR 9584");
  await expect(page.locator("#time")).toHaveAttribute("datetime", /^2026-06-10T10:0/);
  expect(await selected(page)).toBe("it");
  // The camera went to the train: Italy, not the default Swiss view.
  await expect
    .poll(() => page.evaluate(() => window.__BERG_E2E__?.trainPoints().filter((t) => t.dataset === "it").length ?? 0), {
      timeout: 30_000,
    })
    .toBeGreaterThan(0);

  await click(page, "#details [data-copy-link]");
  await expect(page.locator("#toast")).toHaveText("Link copied");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(params(copied).get("train")).toBe("it/2026-06-10/FR 9584");
  expect(params(copied).get("t")).toMatch(/^2026-06-10T10:0/);
  expect(params(copied).has("e2e")).toBe(false);

  await click(page, "#details [data-stop-spectating]");
  await expect.poll(() => params(page.url()).has("train"), { timeout: 15_000 }).toBe(false);
  expect(params(page.url()).has("e2e")).toBe(true);
});

test("a train link without a time, as the address bar has it, opens at departure", async ({ page }) => {
  await open(page, "&train=ch/2026-06-10/ch:1:sjyid:100001:151-001");
  await expect(page.locator("#details .eyebrow")).toHaveText("Spectating train · 1× playback", { timeout: 60_000 });
  await expect(page.locator("#time")).toHaveAttribute("datetime", /^2026-06-10T08:4[78]:/);
  expect(params(page.url()).get("train")).toBe("ch/2026-06-10/ch:1:sjyid:100001:151-001");
});

test("a shared moment restores the time and the framing", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page, "&t=2026-06-10T10:00:00Z&at=47.3780/8.5400/11.0");
  await click(page, "#playback-button");
  await expect(page.locator("#time")).toHaveAttribute("datetime", /^2026-06-10T1[01]:/);
  await expect(page.getByRole("button", { name: "Run at 60×" })).toHaveAttribute("aria-pressed", "true");
  await click(page, "#share-button");
  await expect(page.locator("#toast")).toHaveText("Link copied");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(params(copied).get("at")).toBe("47.3780/8.5400/11.0");
  expect(params(copied).has("train")).toBe(false);
});

test("a link to a train that is not in the data says so and still opens the map", async ({ page }) => {
  await open(page, "&train=ch/2026-06-10/no-such-train");
  await expect(page.locator("#details h2")).toHaveText("Could not open this train");
  await expect(page.locator("#details .empty")).toHaveText("It is not in the published data for 10/06/2026.");
  await expect(page.locator("#time")).toHaveAttribute("datetime", /^2026-06-10T/);
});

test("lists popular replays, opens one, and counts it after following it", async ({ page }) => {
  const posted: unknown[] = [];
  await page.route("**/api/popular", async (route) => {
    if (route.request().method() === "POST") {
      posted.push(route.request().postDataJSON());
      await route.fulfill({ status: 204 });
    } else {
      await route.fulfill({
        json: { trains: [{ ...TRAIN, views: 12 }, { ...TRAIN, dataset: "xx", views: 9 }, { trip: "<b>", views: 5 }] },
      });
    }
  });
  await open(page, "");
  await click(page, "#playback-button");
  await click(page, "#command-button");
  const items = page.locator("#command-results .command-item");
  await expect(page.locator("#command-results h3")).toHaveText(["Popular this week", "Worth watching"]);
  // The unknown country and the malformed entry are dropped; the popular train is not repeated.
  await expect(items).toHaveCount(5);
  await expect(items.first()).toContainText("followed 12 times");
  // Typing replaces the list.
  await page.locator("#command-input").fill("Finland");
  await expect(page.locator("#command-results h3")).toHaveCount(0);
  await page.locator("#command-input").fill("");
  await items.first().evaluate((element: HTMLElement) => element.click());

  await expect(page.locator("#details .eyebrow")).toContainText("Spectating train", { timeout: 60_000 });
  expect(await selected(page)).toBe("it");
  await expect.poll(() => params(page.url()).get("train"), { timeout: 15_000 }).toBe("it/2026-06-10/FR 9584");
  expect(posted).toEqual([]);
  await expect.poll(() => posted, { timeout: 40_000 }).toEqual([TRAIN]);
});

test("without the popular service, the hand-picked trains remain and each one exists", async ({ page }) => {
  test.setTimeout(360_000); // five countries' networks and day files, one after another
  await page.route("**/api/popular", (route) => route.fulfill({ status: 503, json: {} }));
  await open(page, "");
  await click(page, "#playback-button");
  for (const [i, dataset] of ["it", "gb", "ch", "at", "fi"].entries()) {
    await click(page, "#command-button");
    await expect(page.locator("#command-results h3")).toHaveText(["Worth watching"]);
    await page.locator("#command-results .command-item").nth(i).evaluate((element: HTMLElement) => element.click());
    await expect(page.locator("#details .eyebrow")).toHaveText("Spectating train · 1× playback", { timeout: 60_000 });
    expect(await selected(page)).toBe(dataset);
    expect(await page.evaluate(() => window.__BERG_E2E__?.selectedRouteIds().length ?? 0)).toBeGreaterThan(4);
    await page.locator("#details-close").evaluate((element: HTMLElement) => element.click());
  }
});
