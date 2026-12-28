import { expect, test } from "@playwright/test";

test("the about page lists every dataset's source and explains privacy", async ({ page }) => {
  await page.goto("/about.html#privacy");
  await expect(page.locator(".source-entry")).toHaveCount(8, { timeout: 30_000 });
  await expect(page.locator(".source-entry", { hasText: "Switzerland" })).toContainText("updated monthly");
  for (const link of await page.locator(".source-entry a").all()) {
    expect(await link.getAttribute("href")).toMatch(/^https:/);
  }
  await expect(page.locator("#privacy")).toBeVisible();
  // The map locks scrolling; this page must scroll.
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(page.locator("#contact")).toBeInViewport();
});

test("the about page survives without the catalog, and the map links to it", async ({ page }) => {
  await page.route("**/catalog.json", (route) => route.abort());
  await page.goto("/about.html");
  await expect(page.locator("#sources-list")).toContainText("could not be loaded");
  const map = await (await page.request.get("/")).text();
  expect(map).toContain('href="/about.html"');
  expect(map).toContain('href="/about.html#privacy"');
});
