import { readFile } from "node:fs/promises";
import { expect as baseExpect, test, type Page } from "@playwright/test";

import { contrastFailures, hoverContrastFailures, smallTargets } from "./a11y-checks";

/*
 * Flows through the map (Phase 16f), against the stub ADS-B provider (e2e/stub-upstream.mjs) and its invented aircraft.
 * Aircraft are drawn on a WebGL canvas, so they are chosen through the search box or the N and P shortcuts, never by
 * clicking pixels. Every wait is for a state on the page, not for a time.
 * Projects (playwright.config.ts): "flows" at 1280x800, "phone" (@phone) at 375x812, "provider-failure" (@failure)
 * alone after the others, because it switches the shared stub to fail.
 */
const STUB = process.env["E2E_STUB_URL"];
test.skip(!STUB, "needs the stub provider, which E2E_BASE_URL runs do not start");

// The map polls the feed every few seconds and the dev server is shared by two workers, so a state can take longer than
// Playwright's default 5 s to show and a whole flow longer than 30 s. Waits stay waits for a state, just longer.
const expect = baseExpect.configure({ timeout: 15_000 });
test.describe.configure({ timeout: 90_000 });

// When a flow fails, print what the page held (stored keys and the first lines of text) into the log: a CI failure
// cannot be looked at, and a missing stored list and a slow page look the same from the assertion alone.
test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  for (const [i, p] of page.context().pages().entries()) {
    const state = await p
      .evaluate(() => ({
        url: location.href,
        watchlist: localStorage.getItem("skydeck:watchlist"),
        watchButtons: [...document.querySelectorAll("button")]
          .map((b) => b.getAttribute("aria-label") ?? "")
          .filter((l) => /watch|panel|details/i.test(l)),
        regions: [
          ...document.querySelectorAll("[role=complementary],[role=region],[role=dialog]"),
        ].map((e) => e.getAttribute("aria-label") ?? e.tagName),
        headings: [...document.querySelectorAll("h1,h2,h3")].map((h) => h.textContent).slice(0, 6),
      }))
      .catch((e: unknown) => ({ error: String(e) }));
    console.log(
      `[flow-debug] ${testInfo.title} (retry ${testInfo.retry}) page ${i}: ${JSON.stringify(state)}`,
    );
  }
});

/** Aircraft the stub places around the default view (SKD999, far away, is only found by a search). */
const COUNT = 12;
const GROUND_HEX = "A5C110";
const ALL_HEX = [
  "A5C101",
  "A5C202",
  "A5C303",
  "A5C404",
  "A5C505",
  "A5C606",
  "A5C707",
  "A5C808",
  "A5C912",
  "AE0909",
  GROUND_HEX,
  "A5C711",
];

async function openMap(page: Page, path = "/") {
  // Mark the first-run guide as seen; one test below looks at the guide itself.
  await page.addInitScript(() => localStorage.setItem("skydeck:guide-seen", "1"));
  await page.goto(path);
  // Wait for the first stub answer: before it the page may not be hydrated yet, and typed text or a click can be lost.
  await expect(page.getByText("Live", { exact: true })).toBeVisible({ timeout: 30_000 });
}

const count = (page: Page, text: string) => page.getByText(text, { exact: true });
const searchBox = (page: Page) =>
  page.getByRole("combobox", { name: "Search flights and airports" });
const panel = (page: Page) => page.getByRole("complementary", { name: "Aircraft details" });
const heading = (page: Page, name: string) => panel(page).getByRole("heading", { name });

/** Types into the search box and chooses the result whose label starts with `label`. */
async function pick(page: Page, query: string, label: string) {
  await searchBox(page).fill(query);
  await page.getByRole("option", { name: new RegExp("^" + label) }).click();
  await expect(heading(page, label)).toBeVisible();
}

test("the map loads and the status chip counts the stub's aircraft", async ({ page }) => {
  await openMap(page);
  await expect(count(page, `${COUNT} ac`)).toBeVisible();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
});

test("search by callsign, registration and hex opens the panel with the stub's values", async ({
  page,
}) => {
  await openMap(page);
  await expect(count(page, `${COUNT} ac`)).toBeVisible();

  await pick(page, "SKD303", "SKD303");
  const p = panel(page);
  for (const value of ["35,000 ft", "480 kt", "N303SD", "B77W", "A5C303", "Heavy jet"])
    await expect(p.getByText(value, { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(p).toBeHidden();

  await pick(page, "N202SD", "SKD202");
  await expect(p.getByText("24,000 ft", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(p).toBeHidden();

  await pick(page, "a5c707", "N707SD");
  await expect(p.getByText("Helicopter", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(p).toBeHidden();

  // Not in the view: Enter asks the server, which asks the stub's search endpoints.
  await searchBox(page).fill("SKD999");
  await searchBox(page).press("Enter");
  await expect(heading(page, "SKD999")).toBeVisible();
  await expect(p.getByText("A5C999", { exact: true })).toBeVisible();
});

test("keyboard only: Enter in the search box moves focus into the panel, Escape gives it back", async ({
  page,
}) => {
  await openMap(page);
  await searchBox(page).fill("SKD303");
  await searchBox(page).press("Enter");
  await expect(heading(page, "SKD303")).toBeVisible();
  await expect(panel(page)).toBeFocused();
  // The next Tab lands on a control inside the panel, not back at the top of the page.
  await page.keyboard.press("Tab");
  await expect(panel(page).locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(searchBox(page)).toBeFocused();
});

test("the route comes from the stub's route lookup", async ({ page }) => {
  await openMap(page);
  await pick(page, "SKD101", "SKD101");
  // The airport codes also appear in the terrain profile under the route, so take the first of each.
  await expect(panel(page).getByText("JFK", { exact: true }).first()).toBeVisible();
  await expect(panel(page).getByText("BOS", { exact: true }).first()).toBeVisible();
});

test("the ruler starts at the selected aircraft and a map click finishes the measurement", async ({
  page,
}) => {
  await openMap(page);
  // Wait for the stub's 7700 aircraft: the emergency banner shares the ruler bar's row and used to cover its buttons.
  await expect(page.getByRole("alert").filter({ hasText: "Emergency squawk" })).toBeVisible({
    timeout: 30_000,
  });
  const ruler = page.getByRole("button", { name: "Measure distance" });
  const startAtAircraft = page.getByRole("button", { name: "Start at the selected aircraft" });

  // With nothing selected the ruler only asks for a start point.
  await ruler.click();
  await expect(page.getByText("Click a start point", { exact: true })).toBeVisible();
  await expect(startAtAircraft).toHaveCount(0);

  await pick(page, "SKD303", "SKD303");
  await startAtAircraft.click();
  await expect(page.getByText("Click a second point", { exact: true })).toBeVisible();
  await expect(startAtAircraft).toHaveCount(0);

  // The second point is an ordinary map click; the readout then shows distance and bearing.
  const map = page.locator("canvas.maplibregl-canvas");
  const box = await map.boundingBox();
  if (!box) throw new Error("map canvas has no size");
  await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.7);
  await expect(page.getByRole("status").getByText(/ · \d{3}° [NESW]{1,3}$/)).toBeVisible();

  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(page.getByText("Click a start point", { exact: true })).toBeVisible();
  await expect(startAtAircraft).toBeVisible();
});

// Accessibility of the aircraft panel (Phase 5f): it only fills with aircraft data, so e2e/a11y.spec.ts (which never
// loads a feed) cannot open it. The emergency aircraft shows the most coloured text.
test("the aircraft panel passes the contrast and target size checks in both themes", async ({
  page,
}) => {
  // Two themes, each with a hover pass over the panel's controls: longer than the other flows on CI.
  test.setTimeout(180_000);
  await openMap(page);
  await pick(page, "SKD711", "SKD711");
  const problems: string[] = [];
  for (const light of [false, true]) {
    await page.evaluate((l) => {
      document.documentElement.classList.toggle("light", l);
      document.documentElement.style.colorScheme = l ? "light" : "dark";
    }, light);
    // Colour transitions (150 ms) would otherwise be measured half way.
    await page.waitForTimeout(400);
    const theme = light ? "light" : "dark";
    for (const f of await contrastFailures(page, panel(page))) problems.push(`${theme}: ${f}`);
    for (const f of await smallTargets(page, panel(page))) problems.push(`${theme}: small ${f}`);
    for (const f of await hoverContrastFailures(page, panel(page))) problems.push(`${theme}: ${f}`);
  }
  expect(problems).toEqual([]);
});

test("N and P step through the aircraft in callsign order", async ({ page }) => {
  await openMap(page);
  await expect(count(page, `${COUNT} ac`)).toBeVisible();
  // Sorted: KNGT91, N505SD, N606SD, N707SD, N808SD, N912SD, SKD101, SKD110, SKD202, SKD303, SKD404, SKD711.
  for (const [key, name] of [
    ["n", "KNGT91"],
    ["n", "N505SD"],
    ["p", "KNGT91"],
    ["p", "SKD711"],
  ] as const) {
    await page.keyboard.press(key);
    await expect(heading(page, name)).toBeVisible();
  }
});

test("filters reduce the count and the CSV holds the aircraft shown", async ({ page }) => {
  await openMap(page);
  await expect(count(page, `${COUNT} ac`)).toBeVisible();
  await page.getByRole("button", { name: "Filters" }).click();

  await page.getByRole("switch", { name: "Hide ground traffic" }).click();
  await expect(count(page, `${COUNT - 1}/${COUNT} ac`)).toBeVisible();

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: `Download the ${COUNT - 1} aircraft shown (CSV)` }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^skydeck-aircraft-.*\.csv$/);
  const lines = (await readFile(await download.path(), "utf8"))
    .trim()
    .split("\n")
    .filter((l) => !l.startsWith("#"));
  expect(lines[0]).toBe(
    "icao_hex,callsign,registration,type,category,operator,latitude,longitude,altitude_ft,ground_speed_kt,track_deg,vertical_rate_fpm,squawk,on_ground",
  );
  const hexes = lines.slice(1).map((l) => l.split(",")[0]);
  expect(hexes.sort()).toEqual(ALL_HEX.filter((h) => h !== GROUND_HEX).sort());
  expect(lines.find((l) => l.startsWith("A5C303,"))).toContain(",SKD303,N303SD,B77W,");

  await page.getByRole("switch", { name: /^Emergency squawks only/ }).click();
  await expect(count(page, `1/${COUNT} ac`)).toBeVisible();
});

test("changing the units in Settings changes the panel's altitude and speed", async ({ page }) => {
  await openMap(page);
  await pick(page, "SKD303", "SKD303");
  const p = panel(page);
  await expect(p.getByText("35,000 ft", { exact: true })).toBeVisible();
  await expect(p.getByText("480 kt", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("radio", { name: "Metric" }).click();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(p.getByText("10,668 m", { exact: true })).toBeVisible();
  await expect(p.getByText("889 km/h", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await settings.getByRole("radio", { name: "Imperial" }).click();
  await page.keyboard.press("Escape");
  await expect(p.getByText("35,000 ft", { exact: true })).toBeVisible();
  await expect(p.getByText("552 mph", { exact: true })).toBeVisible();
});

test("watchlist: watch, survive a reload, remove; recently viewed lists what was opened", async ({
  page,
}) => {
  await openMap(page);
  await pick(page, "SKD202", "SKD202");
  await panel(page).getByRole("button", { name: "Watch this aircraft" }).click();
  await expect(panel(page).getByRole("button", { name: "Watching this aircraft" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.keyboard.press("Escape");

  const dialog = page.getByRole("dialog", { name: "Watchlist" });
  const watched = dialog.getByRole("region", { name: "Watched items" });
  const item = watched.getByRole("button", { name: "Show Aircraft N202SD" });
  await page.getByRole("button", { name: "Watchlist, 1 items" }).click();
  await expect(item).toBeVisible();
  await expect(dialog.getByRole("region", { name: "Recently viewed flights" })).toContainText(
    "SKD202",
  );

  await page.reload();
  await expect(page.getByText("Live", { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Watchlist, 1 items" }).click();
  await expect(item).toBeVisible();
  await expect(dialog.getByRole("region", { name: "Recently viewed flights" })).toContainText(
    "SKD202",
  );
  await watched.getByRole("button", { name: "Stop watching N202SD" }).click();
  await expect(item).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Watchlist", exact: true })).toBeVisible();
});

test("saved views: save, go to and delete", async ({ page }) => {
  const latLon = () => {
    const p = new URL(page.url()).searchParams;
    return [Number(p.get("lat")), Number(p.get("lon"))];
  };
  await openMap(page, "/?lat=40.72&lon=-73.95&z=9");
  await expect(count(page, `${COUNT} ac`)).toBeVisible();
  await page.getByRole("button", { name: "Saved views" }).click();
  await page.getByRole("textbox", { name: "Name for the saved view" }).fill("Harbour");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Harbour", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto("/?lat=42.36&lon=-71.01&z=8");
  await expect(page.getByText("Live", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect.poll(latLon).toEqual([42.36, -71.01]);
  await page.getByRole("button", { name: "Saved views" }).click();
  await page.getByRole("button", { name: "Harbour", exact: true }).click();
  // Back at the saved view (40.72, -73.95), within the rounding the address uses.
  await expect
    .poll(
      () => {
        const [lat, lon] = latLon();
        return Math.abs(lat - 40.72) < 0.02 && Math.abs(lon + 73.95) < 0.02;
      },
      { timeout: 15_000 },
    )
    .toBe(true);

  await page.getByRole("button", { name: "Saved views" }).click();
  await page.getByRole("button", { name: "Delete saved view Harbour" }).click();
  await expect(page.getByRole("button", { name: "Harbour", exact: true })).toHaveCount(0);
  await expect(page.getByText(/^Saved views stay in this browser/)).toBeVisible();
});

test("without the basemap style the map still moves to a saved view", async ({ page }) => {
  // OpenFreeMap down, or a network that blocks it (as in some cloud containers). Without a loaded style MapLibre ran no
  // camera moves at all, so going to a saved view, a search result or an airport did nothing.
  await page.route("https://tiles.openfreemap.org/styles/**", (route) => route.abort());
  await page.addInitScript(() =>
    localStorage.setItem(
      "skydeck:saved-views",
      JSON.stringify([{ name: "Harbour", lat: 40.72, lon: -73.95, zoom: 9 }]),
    ),
  );
  await openMap(page, "/?lat=42.36&lon=-71.01&z=8");
  await page.getByRole("button", { name: "Saved views" }).click();
  await page.getByRole("button", { name: "Harbour", exact: true }).click();
  // Within the rounding the address uses, as in the saved views flow above.
  await expect
    .poll(() => {
      const p = new URL(page.url()).searchParams;
      const [lat, lon] = [Number(p.get("lat")), Number(p.get("lon"))];
      return Math.abs(lat - 40.72) < 0.02 && Math.abs(lon + 73.95) < 0.02 && p.get("z") === "9";
    })
    .toBe(true);
});

test("after falling back, the map puts the real basemap back once its style answers again", async ({
  page,
  context,
}) => {
  // The style fails first, then answers with a stand-in whose one tile address shows that the map switched to it.
  let styleUp = false;
  await page.route("https://tiles.openfreemap.org/**", (route) => {
    const url = route.request().url();
    if (styleUp && url.includes("/styles/"))
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          version: 8,
          glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
          sources: {
            back: {
              type: "raster",
              tiles: ["https://tiles.openfreemap.org/sd-back-tile/{z}/{x}/{y}.png"],
              tileSize: 256,
            },
          },
          layers: [{ id: "back", type: "raster", source: "back" }],
        }),
      });
    return route.abort();
  });
  const fellBack = page.waitForEvent("console", (m) =>
    m.text().includes("using a plain background"),
  );
  await openMap(page);
  await fellBack;

  styleUp = true;
  const tile = page.waitForRequest(/\/sd-back-tile\//, { timeout: 15_000 });
  // Coming back online checks at once instead of waiting for the next try.
  await context.setOffline(true);
  await context.setOffline(false);
  await tile;
  // The tracker keeps working on the restored style.
  await expect(count(page, `${COUNT} ac`)).toBeVisible();
});

test("the address carries the selected aircraft and reopening it selects it again", async ({
  page,
  context,
}) => {
  await openMap(page);
  await pick(page, "SKD101", "SKD101");
  await expect.poll(() => new URL(page.url()).searchParams.get("hex")).toBe("a5c101");

  const second = await context.newPage();
  // A slow device: the shared selection used to be lost when the heavy first render kept being interrupted.
  const cdp = await context.newCDPSession(second);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 });
  await second.goto(page.url());
  await expect(second.getByText("Live", { exact: true })).toBeVisible({ timeout: 30_000 });
  // Passes alone every time; with two workers on one dev server the panel can take more than one feed cycle to show.
  await expect(heading(second, "SKD101")).toBeVisible({ timeout: 30_000 });
});

test("alert rules: plain English and the form both make rules that fit the stub data", async ({
  page,
}) => {
  await openMap(page);
  await expect(count(page, `${COUNT} ac`)).toBeVisible();
  await page.getByRole("button", { name: "Watchlist", exact: true }).click();
  await page.getByRole("button", { name: /^Alert rules/ }).click();
  const rules = page.getByRole("dialog", { name: "Alert rules" });
  const conditions = rules.getByRole("region", { name: "Rule conditions" });
  const yours = rules.getByRole("region", { name: "Your rules" });

  await rules.getByLabel("Describe it in plain English").fill("helicopter below 3,000 ft");
  await rules.getByRole("button", { name: "Understand" }).click();
  await expect(conditions.getByRole("checkbox", { name: "Helicopter" })).toBeChecked();
  await expect(conditions.getByLabel("Below (ft)")).toHaveValue("3000");
  // Only N707SD (a helicopter at 1,200 ft).
  await expect(conditions).toContainText("1 aircraft match this right now.");
  await rules.getByRole("button", { name: "Create rule" }).click();
  await expect(yours.getByRole("listitem")).toHaveCount(1);
  await expect(yours.getByRole("listitem").first()).toContainText("1 matching now");

  await conditions.getByRole("checkbox", { name: "Heavy jet" }).check();
  await conditions.getByLabel("Above (ft)").fill("30000");
  // Only SKD303 (a heavy jet at 35,000 ft).
  await expect(conditions).toContainText("1 aircraft match this right now.");
  await rules.getByRole("button", { name: "Create rule" }).click();
  await expect(yours.getByRole("listitem")).toHaveCount(2);
  await expect(yours.getByRole("listitem").nth(1)).toContainText("1 matching now");
});

test("share menu: a picture of the map with a footer is saved", async ({ page }) => {
  await openMap(page);
  await pick(page, "SKD101", "SKD101");
  await page.getByRole("button", { name: "Share this view" }).click();
  const saved = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save picture" }).click();
  const file = await saved;
  expect(file.suggestedFilename()).toMatch(/^skydeck-skd101-\d{8}T\d{4}Z\.png$/);
  const png = await readFile(await file.path());
  // Width and height from the PNG header: the map's width, and taller than the map by the footer.
  expect(png.subarray(1, 4).toString()).toBe("PNG");
  expect(png.readUInt32BE(16)).toBe(1280);
  expect(png.readUInt32BE(20)).toBeGreaterThan(800);
  // The map really is in it: a blank capture compresses to far less.
  const colours = await page.evaluate(async (b64) => {
    const img = await createImageBitmap(await (await fetch("data:image/png;base64," + b64)).blob());
    const c = new OffscreenCanvas(img.width, img.height).getContext("2d")!;
    c.drawImage(img, 0, 0);
    const d = c.getImageData(0, 0, img.width, 800).data;
    const seen = new Set<number>();
    for (let i = 0; i < d.length; i += 4) seen.add((d[i]! << 16) | (d[i + 1]! << 8) | d[i + 2]!);
    return seen.size;
  }, png.toString("base64"));
  expect(colours).toBeGreaterThan(20);
});

test("alert rules: planes over my home makes a rule from the device's location", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 40.123456, longitude: -73.987654 });
  await openMap(page);
  await page.getByRole("button", { name: "Watchlist", exact: true }).click();
  await page.getByRole("button", { name: /^Alert rules/ }).click();
  const rules = page.getByRole("dialog", { name: "Alert rules" });
  const home = rules.getByRole("region", { name: "Planes over my home" });
  await home.getByRole("radio", { name: "5 nm" }).click();
  await home.getByRole("button", { name: "Use my location" }).click();
  await expect(rules.getByRole("region", { name: "Rule conditions" })).toContainText(
    "About to pass within 5 nm of my home (next 5 min)",
  );
  await rules.getByRole("button", { name: "Create rule" }).click();
  await expect(rules.getByRole("region", { name: "Your rules" })).toContainText(
    "about to pass within 5 nm of my home",
  );
  // About 100 m is all the rule keeps of the location.
  const area = await page.evaluate(
    () => JSON.parse(localStorage.getItem("skydeck:alert-rules") ?? "[]")[0].conditions.area,
  );
  expect([area.lat, area.lon]).toEqual([40.123, -73.988]);
});

test("quiet hours: the switch shows the times and both are remembered", async ({ page }) => {
  await openMap(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("switch", { name: /Hold messages back at night/ }).click();
  await settings.getByLabel("From").fill("21:30");
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("skydeck:quiet-hours")))
    .toBe(JSON.stringify({ on: true, from: 1290, to: 420 }));
});

/** Must match SUPABASE_URL in playwright.config.ts. */
const SUPABASE = "https://stub.supabase.test";
const PUSH_ENDPOINT = "https://fcm.googleapis.com/fcm/send/e2e-browser";
type Row = Record<string, unknown>;

/** The two push tables in memory, behind the part of Supabase's REST API the page uses; other reads are empty. */
async function stubAccount(page: Page) {
  const db: Record<string, Row[]> = { push_subscriptions: [], push_rules: [] };
  await page.route(`${SUPABASE}/**`, async (route) => {
    const request = route.request();
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": request.headers()["access-control-request-headers"] ?? "",
      "access-control-allow-methods": "GET, HEAD, POST, PATCH, DELETE",
    };
    const method = request.method();
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
    const url = new URL(request.url());
    const table = url.pathname.replace("/rest/v1/", "");
    const rows = db[table];
    if (!rows) return route.fulfill({ headers, json: [] });
    const matches = (row: Row) =>
      [...url.searchParams].every(([column, filter]) => {
        if (filter.startsWith("eq.")) return row[column] === filter.slice(3);
        if (!filter.startsWith("in.(")) return true;
        return filter.slice(4, -1).replaceAll('"', "").split(",").includes(String(row[column]));
      });
    if (method === "GET") return route.fulfill({ headers, json: rows.filter(matches) });
    if (method === "POST") rows.push(...[request.postDataJSON() as Row | Row[]].flat());
    if (method === "PATCH")
      for (const row of rows.filter(matches)) Object.assign(row, request.postDataJSON());
    if (method === "DELETE") db[table] = rows.filter((row) => !matches(row));
    return route.fulfill({ status: method === "POST" ? 201 : 204, headers });
  });
  return db;
}

/**
 * A signed-in visitor with two saved rules (one with an area), and a stand-in for the browser's push service: the
 * dev server registers no service worker, and a real subscription would call the browser maker's server.
 */
async function signedInWithFakePush(page: Page, permission: "granted" | "denied") {
  await page.addInitScript(
    ({ endpoint, answer }) => {
      const user = { id: "e2e-user", aud: "authenticated", email: "e2e@example.test" };
      localStorage.setItem(
        "sb-stub-auth-token",
        JSON.stringify({
          access_token: "e2e.e2e.e2e",
          refresh_token: "e2e",
          token_type: "bearer",
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user,
        }),
      );
      const rule = { enabled: true, createdAt: 1 };
      const area = { lat: 40.7, lon: -74, radiusNm: 40, label: "New York" };
      localStorage.setItem(
        "skydeck:alert-rules",
        JSON.stringify([
          { ...rule, id: "near", name: "Near me", conditions: { kinds: ["helicopter"], area } },
          { ...rule, id: "anywhere", name: "Anywhere", conditions: { kinds: ["helicopter"] } },
        ]),
      );
      let current: object | null = null;
      const pushManager = {
        getSubscription: async () => current,
        subscribe: async () =>
          (current = {
            toJSON: () => ({ endpoint, keys: { p256dh: "e2e-p256dh", auth: "e2e-auth" } }),
            unsubscribe: async () => {
              current = null;
              return true;
            },
          }),
      };
      navigator.serviceWorker.getRegistration = async () =>
        ({ pushManager }) as unknown as ServiceWorkerRegistration;
      class FakeNotification {
        static permission = "default";
        static requestPermission = async () => (FakeNotification.permission = answer);
      }
      Object.defineProperty(window, "Notification", {
        configurable: true,
        value: FakeNotification,
      });
    },
    { endpoint: PUSH_ENDPOINT, answer: permission },
  );
}

async function openPushSwitch(page: Page) {
  await openMap(page);
  await page.getByRole("button", { name: "Watchlist", exact: true }).click();
  await page.getByRole("button", { name: /^Alert rules/ }).click();
  const rules = page.getByRole("dialog", { name: "Alert rules" });
  const section = rules.getByRole("region", { name: "Alerts while SkyDeck is closed" });
  const toggle = section.getByRole("switch");
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  return { section, toggle };
}

test("closed-page alerts: on saves this browser and its area rules, off removes both", async ({
  page,
}) => {
  const db = await stubAccount(page);
  await signedInWithFakePush(page, "granted");
  const { section, toggle } = await openPushSwitch(page);

  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(section).toContainText("On for this browser.");
  expect(db["push_subscriptions"]).toEqual([
    { user_id: "e2e-user", endpoint: PUSH_ENDPOINT, p256dh: "e2e-p256dh", auth: "e2e-auth" },
  ]);
  // The rule without an area cannot be checked while the page is closed, so it is not uploaded.
  await expect.poll(() => db["push_rules"]!.map((r) => r["rule_id"])).toEqual(["near"]);

  await toggle.click();
  await expect(section).toContainText("Off for this browser.");
  await expect(toggle).not.toBeChecked();
  expect(db).toEqual({ push_subscriptions: [], push_rules: [] });
});

test("closed-page alerts: blocked notifications save nothing and say why", async ({ page }) => {
  const db = await stubAccount(page);
  await signedInWithFakePush(page, "denied");
  const { section, toggle } = await openPushSwitch(page);

  await toggle.click();
  await expect(section.getByRole("alert")).toContainText("Notifications are blocked");
  await expect(toggle).toBeDisabled();
  expect(db).toEqual({ push_subscriptions: [], push_rules: [] });
});

test("opening aircraft adds their types to the collection", async ({ page }) => {
  await openMap(page);
  await pick(page, "SKD303", "SKD303");
  await pick(page, "N707SD", "N707SD");
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  const types = page
    .getByRole("dialog", { name: "Collection" })
    .getByRole("region", { name: "Types collected" });
  await expect(types).toContainText("B77W");
  await expect(types).toContainText("EC35");
});

test("the emergency banner appears for the 7700 aircraft and opens it", async ({ page }) => {
  await openMap(page);
  // An emergency code is shown once it was seen in two updates at least 5 s apart.
  const banner = page.getByRole("alert").filter({ hasText: "Emergency squawk" });
  await expect(banner).toBeVisible({ timeout: 30_000 });
  await banner.getByRole("button", { name: /^SKD711 · 7700/ }).click();
  await expect(heading(page, "SKD711")).toBeVisible();
});

test("clean view (K) hides the tools, Escape brings them back, ? lists the shortcuts", async ({
  page,
}) => {
  await openMap(page);
  await expect(count(page, `${COUNT} ac`)).toBeVisible();
  const settings = page.getByRole("button", { name: "Settings", exact: true });

  await page.keyboard.press("k");
  await expect(settings).toBeHidden();
  await expect(searchBox(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "Exit clean view (K or Esc)" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeVisible();
  await expect(searchBox(page)).toBeVisible();

  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help).toBeVisible();
  await expect(help).toContainText("Select the next aircraft");
});

test("the first-run guide shows once, can be skipped and does not come back", async ({ page }) => {
  await page.goto("/");
  const guide = page.getByRole("dialog", { name: "The live map" });
  await expect(guide).toBeVisible();
  await expect(guide).toContainText("Quick guide · 1 of 5");
  await guide.getByRole("button", { name: "Skip" }).click();
  await expect(guide).toBeHidden();

  await page.reload();
  await expect(count(page, `${COUNT} ac`)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("the replay bar opens from History and Back to live returns", async ({ page }) => {
  test.setTimeout(90_000);
  await openMap(page);
  const history = page.getByRole("button", { name: "Replay the last minutes" });
  // Replay needs about 20 s of recording.
  await expect(history).toBeEnabled({ timeout: 60_000 });
  await history.click();
  const bar = page.getByRole("region", { name: "Replay" });
  await expect(bar).toBeVisible();
  await expect(page.getByText("Replay", { exact: true }).first()).toBeVisible();
  await bar.getByRole("button", { name: "Back to live" }).click();
  await expect(bar).toBeHidden();
  await expect(history).toBeVisible();
});

test(
  "provider failure shows the busy notice and recovers",
  { tag: "@failure" },
  async ({ page, request }) => {
    test.setTimeout(120_000);
    await openMap(page);
    await expect(count(page, `${COUNT} ac`)).toBeVisible();
    const notice = page.getByText("Live data is busy. Retrying…", { exact: true });
    try {
      expect((await request.get(`${STUB}/__stub/fail?status=500`)).ok()).toBe(true);
      await expect(notice).toBeVisible({ timeout: 45_000 });
      await expect(page.getByText("Delayed", { exact: true })).toBeVisible();
      expect((await request.get(`${STUB}/__stub/fail?status=0`)).ok()).toBe(true);
      // The page backs off after a failure, so the next try can be up to 14 s away.
      await expect(notice).toBeHidden({ timeout: 60_000 });
      await expect(page.getByText("Live", { exact: true })).toBeVisible();
    } finally {
      await request.get(`${STUB}/__stub/fail?status=0`);
    }
  },
);

test(
  "phone: choosing an aircraft opens the bottom sheet, the handle opens and closes it",
  { tag: "@phone" },
  async ({ page }) => {
    await openMap(page);
    await searchBox(page).fill("SKD303");
    await page.getByRole("option", { name: /^SKD303/ }).click();
    const sheet = page.getByRole("region", { name: "Aircraft details" });
    await expect(sheet.getByRole("heading", { name: "SKD303" })).toBeVisible();
    await expect(panel(page)).toBeHidden();

    const handle = sheet.getByRole("button", { name: "Toggle details" });
    await expect(handle).toHaveAttribute("aria-expanded", "false");
    await expect(sheet.getByText("35,000 ft", { exact: true })).toBeVisible();
    await handle.click();
    await expect(handle).toHaveAttribute("aria-expanded", "true");
    // "Ground speed" is both a summary label and a row label in the open sheet; the first is enough.
    await expect(sheet.getByText("Ground speed", { exact: true }).first()).toBeVisible();
    await handle.click();
    await expect(handle).toHaveAttribute("aria-expanded", "false");
    await expect(sheet.getByText("Ground speed", { exact: true }).first()).toBeHidden();
  },
);

test("an aircraft page shows the live state, watches it, and opens the map", async ({ page }) => {
  await openMap(page);
  await pick(page, "SKD303", "SKD303");
  await panel(page).getByRole("link", { name: "Open this aircraft's page" }).click();
  await expect(page).toHaveURL(/\/aircraft\/a5c303$/);
  const main = page.locator("main");
  await expect(main.getByRole("heading", { level: 1, name: "N303SD" })).toBeVisible();
  await expect(main.getByRole("status")).toContainText("In level flight as SKD303");
  await expect(main.getByText("35,000 ft")).toBeVisible();
  await expect(main.getByText(/Last opened .* as flight SKD303/)).toBeVisible();
  await main.getByRole("button", { name: "Watch", exact: true }).click();
  await expect(main.getByRole("button", { name: "Watching" })).toBeVisible();
  expect(await contrastFailures(page)).toEqual([]);
  expect(await smallTargets(page, main)).toEqual([]);
  await main.getByRole("link", { name: "Show it on the map" }).click();
  await expect(heading(page, "SKD303")).toBeVisible();

  // An aircraft nobody receives, and an address that is no aircraft.
  await page.goto("/aircraft/N1ZZ");
  await expect(page.getByRole("status")).toContainText("Not received at the moment");
  expect((await page.goto("/aircraft/nonsense"))!.status()).toBe(404);
});

test("an airline from the list opens the map with only its aircraft", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("skydeck:guide-seen", "1"));
  await page.goto("/airlines");
  await page.waitForLoadState("networkidle");
  await page.getByLabel("Find an airline or a code").fill("lufthansa");
  await page.getByRole("link", { name: /^Lufthansa\s*DLH/ }).click();
  // The stub's invented flights belong to no airline, so the filter leaves none.
  await expect(count(page, `0/${COUNT} ac`)).toBeVisible();
  await expect(page).not.toHaveURL(/airline=/);
});

test("Traffic statistics count the loaded aircraft, and a record selects its aircraft", async ({
  page,
}) => {
  await openMap(page);
  await expect(count(page, `${COUNT} ac`)).toBeVisible();
  const filters = page.getByRole("button", { name: "Filters", exact: true });
  await filters.click();
  await page.getByRole("button", { name: "Traffic statistics" }).click();
  const dialog = page.getByRole("dialog", { name: "Traffic statistics" });
  await expect(dialog).toContainText(new RegExp(`Aircraft\\s*${COUNT}|${COUNT}\\s*Aircraft`));
  await expect(dialog.getByRole("listitem").filter({ hasText: "Helicopter" })).toContainText("1");
  await expect(dialog).toContainText(`${COUNT} different aircraft received`);
  for (const light of [false, true]) {
    await page.evaluate((l) => document.documentElement.classList.toggle("light", l), light);
    await page.waitForTimeout(400); // the opening animation or the theme change: a mix of both would measure low
    expect(await contrastFailures(page, dialog)).toEqual([]);
    expect(await smallTargets(page, dialog)).toEqual([]);
    expect(await hoverContrastFailures(page, dialog)).toEqual([]);
  }

  // Escape gives focus back to the Filters button, whose popover closed when the dialog opened.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(filters).toBeFocused();

  await filters.click();
  await page.getByRole("button", { name: "Traffic statistics" }).click();
  await dialog.getByRole("button", { name: /^Highest/ }).click();
  await expect(dialog).toBeHidden();
  await expect(heading(page, "SKD303")).toBeVisible();
});

test("Look up lists the aircraft over a typed place, with directions, and opens one on the map", async ({
  page,
}) => {
  const response = await page.goto("/look-up");
  expect(response!.headers()["permissions-policy"]).toContain("camera=(self)");
  await page.waitForLoadState("networkidle");
  await page.getByLabel("Or an airport code or coordinates").fill("nowhere");
  await page.getByRole("button", { name: "Look", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("not an airport code");

  await page.getByLabel("Or an airport code or coordinates").fill("JFK");
  await page.getByRole("button", { name: "Look", exact: true }).click();
  await expect(page.getByText(/^\d+ aircraft in the sky over .*\(JFK\)\.$/)).toBeVisible();
  const list = page.getByRole("list", { name: "Aircraft in the sky, highest first" });
  const row = list.getByRole("listitem").filter({ hasText: "SKD303" });
  await expect(row).toContainText(/Look .*\(\d+° up\)/);
  await expect(row).toContainText("35,000 ft");
  // The aircraft on the ground at JFK is not in the sky.
  await expect(list.getByText("SKD110")).toBeHidden();
  expect(await contrastFailures(page)).toEqual([]);
  expect(await smallTargets(page, page.locator("main"))).toEqual([]);

  // A simulated phone held up towards the north: the visitor allows motion access (the headless shell refuses it
  // otherwise), the sensors answer, and the page says where it points.
  await page.context().grantPermissions(["accelerometer", "gyroscope", "magnetometer"]);
  await page.getByRole("button", { name: "Point my phone at the sky" }).click();
  await page.evaluate(() => {
    const name =
      "ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation";
    // Repeated, as a real sensor does: the page starts listening a moment after the tap.
    setInterval(
      () =>
        window.dispatchEvent(
          new DeviceOrientationEvent(name, { absolute: true, alpha: 0, beta: 120, gamma: 0 }),
        ),
      100,
    );
  });
  await expect(page.getByText("Pointing north, 30° up")).toBeVisible();
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByText(/^Pointing/)).toBeHidden();

  await row.getByRole("link", { name: /^Open on the map.*SKD303/ }).click();
  await expect(page).toHaveURL(/hex=a5c303/);
});

test("Discord alerts: a webhook is tested, kept in this browser only, and gets the page's alerts", async ({
  page,
}) => {
  // Discord itself is never contacted: the browser's requests to it end here.
  const token = "e2e-invented-token_".repeat(4);
  const posts: { content: string; allowed_mentions: unknown }[] = [];
  let status = 404;
  await page.route("https://discord.com/**", async (route) => {
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (route.request().method() === "POST") posts.push(route.request().postDataJSON());
    await route.fulfill({ status, headers });
  });
  const leaks: string[] = [];
  page.on("request", (r) => {
    const elsewhere = !r.url().startsWith("https://discord.com/");
    if (elsewhere && (r.url() + (r.postData() ?? "")).includes(token)) leaks.push(r.url());
  });

  await openMap(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  const address = settings.getByLabel("Discord webhook address");
  const connect = settings.getByRole("button", { name: "Connect and send a test" });
  await address.fill("https://example.test/api/webhooks/123456789012345678/" + token);
  await connect.click();
  await expect(settings.getByText("This is not a Discord webhook address.")).toBeVisible();
  expect(posts).toHaveLength(0);

  await address.fill("https://discord.com/api/webhooks/123456789012345678/" + token);
  await connect.click();
  await expect(settings.getByText("Discord does not know this webhook.")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("skydeck:discord"))).toBeNull();

  status = 200;
  await connect.click();
  await expect(settings.getByText("Sent. Look in your Discord channel.")).toBeVisible();
  await expect(settings.getByRole("switch", { name: /Send alerts to Discord/ })).toBeChecked();
  await expect(settings.getByText("ending in 5678")).toBeVisible();
  // Once saved, the address is not shown again.
  expect(await settings.innerHTML()).not.toContain(token);
  expect(await contrastFailures(page, settings)).toEqual([]);
  expect(await smallTargets(page, settings)).toEqual([]);

  // SKD711 squawks 7700, so watching it raises an alert as soon as the map has loaded it.
  await page.evaluate(() =>
    localStorage.setItem(
      "skydeck:watchlist",
      JSON.stringify([{ kind: "aircraft", key: "a5c711", label: "N711SD", addedAt: 1 }]),
    ),
  );
  posts.length = 0;
  await page.reload();
  await expect.poll(() => posts.length, { timeout: 30_000 }).toBe(1);
  expect(posts[0]!.content).toContain("SKD711 is squawking general emergency code 7700");
  expect(posts[0]!.content).toContain("/aircraft/a5c711");
  expect(posts[0]!.allowed_mentions).toEqual({ parse: [] });
  expect(leaks).toEqual([]);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await settings.getByRole("button", { name: "Remove webhook" }).click();
  await expect(address).toHaveValue("");
  expect(await page.evaluate(() => localStorage.getItem("skydeck:discord"))).toBeNull();
});

test("Lightning: off by default, says when its pictures do not load, and draws them once they do", async ({
  page,
}) => {
  let up = false;
  const asked: URL[] = [];
  // A 1 by 1 pixel PNG stands in for NOAA's picture.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
    "base64",
  );
  await page.route("https://nowcoast.noaa.gov/**", (route) => {
    asked.push(new URL(route.request().url()));
    return up
      ? route.fulfill({
          contentType: "image/png",
          headers: { "access-control-allow-origin": "*" },
          body: png,
        })
      : route.abort();
  });
  await openMap(page);
  await page.getByRole("button", { name: "Layers" }).click();
  const lightning = page.getByRole("switch", { name: /^Lightning/ });
  await expect(lightning).not.toBeChecked();
  expect(asked).toHaveLength(0);

  await lightning.click();
  const notice = page
    .getByRole("status")
    .filter({ hasText: "Lightning could not be fully loaded" });
  await expect(notice).toHaveCount(1);
  expect(asked[0]?.searchParams.get("layers")).toBe("ldn_lightning_strike_density");
  // The map filled in the area of each tile.
  expect(asked[0]?.searchParams.get("bbox")?.split(",").map(Number).every(Number.isFinite)).toBe(
    true,
  );

  up = true;
  await lightning.click();
  await expect(notice).toHaveCount(0);
  const arrived = page.waitForResponse(/nowcoast\.noaa\.gov/);
  await lightning.click();
  await arrived;
  await expect(lightning).toBeChecked();
  await expect(notice).toHaveCount(0);
});
