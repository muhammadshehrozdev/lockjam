import { expect, test, type Page } from "@playwright/test";

const headline = (page: Page) => page.getByTestId("verdict");
const editor = (page: Page) => page.getByRole("textbox", { name: "Migration SQL" });

/** Lets every copy go through to the real clipboard, and remembers what was copied. */
async function recordCopies(page: Page) {
  await page.addInitScript(() => {
    const { clipboard } = navigator;
    const writeText = clipboard.writeText.bind(clipboard);
    const write = clipboard.write.bind(clipboard);
    const remember = (text: string) => void (document.documentElement.dataset.copied = text);
    clipboard.writeText = async (text) => {
      await writeText(text);
      remember(text);
    };
    clipboard.write = async (items) => {
      await write(items);
      remember(await (await items[0].getType("text/plain")).text());
    };
  });
  return () => page.evaluate(() => document.documentElement.dataset.copied ?? "");
}

async function type(page: Page, sql: string) {
  await editor(page).fill(sql);
}

test("opens with a finished result and no errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await expect(headline(page)).toHaveText("Writes to orders stop for about 35 s");
  await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
  await page.waitForTimeout(500);
  expect(errors).toEqual([]);
});

test("shows the result even before scripts run", async ({ browser }) => {
  const page = await browser.newPage({ javaScriptEnabled: false });
  await page.goto("/");
  await expect(headline(page)).toHaveText("Writes to orders stop for about 35 s");
});

test("every example causes a jam and offers a safer version", async ({ page }) => {
  await page.goto("/");
  for (const button of await page.getByRole("group", { name: "Examples" }).getByRole("button").all()) {
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(headline(page)).toHaveText(/stop for|Nothing can use|pile up/);
    await expect(page.getByRole("heading", { name: "The safer version" })).toBeVisible();
  }
});

test("analyses what you type, with settings for each table", async ({ page }) => {
  await page.goto("/");
  await type(page, "ALTER TABLE shop.invoices ALTER COLUMN id TYPE bigint;");
  await expect(headline(page)).toHaveText(/^Nothing can use shop\.invoices for about/);
  await expect(page.getByRole("group", { name: "shop.invoices" })).toBeVisible();

  const before = await headline(page).textContent();
  const rows = page.getByRole("slider", { name: "Rows" });
  await rows.focus();
  await page.keyboard.press("End");
  await expect(rows).toHaveAttribute("aria-valuetext", "1B");
  await expect(headline(page)).not.toHaveText(before!);
});

test("points at the line with a syntax error and marks the old result as old", async ({ page }) => {
  await page.goto("/");
  await type(page, "SELECT 1;\nALTER TABEL orders ADD a int;");
  await expect(headline(page)).toHaveText("Line 2 has a syntax error");
  await expect(page.getByText("still show the last version that worked")).toBeVisible();
});

test("asks for a migration when the editor is empty", async ({ page }) => {
  await page.goto("/");
  await type(page, "  -- nothing yet");
  await expect(headline(page)).toHaveText("Paste a migration to see what it does");
});

test("reports what Postgres refuses inside a transaction", async ({ page }) => {
  await page.goto("/");
  await type(page, "CREATE INDEX CONCURRENTLY i ON orders (a);");
  await expect(headline(page)).toHaveText("Nobody notices this migration");
  await page.getByRole("checkbox", { name: /one transaction/ }).check();
  await expect(headline(page)).toHaveText("Postgres stops at line 1");
});

test("share links bring back the SQL and the settings, and nothing is sent to a server", async ({ page, context, browserName }) => {
  // Only headless Chromium asks for this; the others do not know these names.
  if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const copied = await recordCopies(page);
  const requests: string[] = [];
  context.on("request", (request) => requests.push(`${request.method()} ${request.url()} ${request.postData() ?? ""}`));
  await page.goto("/");
  await type(page, "CREATE INDEX i ON salaries (a);");
  await expect(headline(page)).toHaveText(/salaries/);
  await page.getByRole("slider", { name: "Rows" }).fill("10");
  await page.getByRole("button", { name: "Copy link" }).click();
  await expect(page.getByRole("button", { name: "Link copied" })).toBeVisible();

  const link = await copied();
  const expected = await headline(page).textContent();
  const other = await context.newPage();
  await other.goto(link);
  await expect(headline(other)).toHaveText(expected!);
  await expect(editor(other)).toHaveText("CREATE INDEX i ON salaries (a);");
  await expect(other.getByRole("slider", { name: "Rows" })).toHaveAttribute("aria-valuetext", "1B");

  const fragment = link.split("#")[1];
  expect(requests.every((line) => line.startsWith("GET ") && !line.includes("salaries") && !line.includes(`?${fragment}`))).toBe(true);
});

test("says so when a link is damaged", async ({ page }) => {
  await page.goto("/#v1=broken");
  await expect(page.getByText("That link is damaged")).toBeVisible();
  await expect(headline(page)).toHaveText(/Writes to orders/);
});

test("explains itself when the parser cannot be downloaded, then recovers", async ({ page }) => {
  await page.route("**/libpg-query.wasm", (route) => route.abort());
  await page.goto("/");
  await type(page, "SELECT 1;");
  await expect(headline(page)).toHaveText("The Postgres parser did not load");
  await page.unroute("**/libpg-query.wasm");
  await type(page, "DROP TABLE orders;");
  await expect(headline(page)).toHaveText(/orders/);
});

test("shows names from the SQL as plain text", async ({ page }) => {
  await page.goto("/");
  await type(page, `CREATE INDEX i ON "<img src=x onerror=alert(1)>" (a);`);
  await expect(headline(page)).toContainText("<img src=x");
  await expect(page.locator("img")).toHaveCount(0);
});

test("the player pauses, and arrow keys move it", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Pause" }).click();
  const position = page.getByRole("slider", { name: "Moment in the migration" });
  await position.focus();
  await page.keyboard.press("Home");
  await expect(position).toHaveAttribute("aria-valuetext", /^0:00 of/);
  await expect(page.getByText("Normal traffic, migration not started").first()).toBeVisible();
  await page.keyboard.press("End");
  await expect(page.getByText("Migration done").first()).toBeVisible();
});

test("does not animate for people who ask for less motion", async ({ browser }) => {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Play" })).toBeVisible();
  await expect(page.getByText(/[1-9][\d,]* waiting/).first()).toBeVisible();
});

test("fits a small phone without sideways scrolling", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  await page.goto("/");
  for (const button of await page.getByRole("group", { name: "Examples" }).getByRole("button").all()) {
    await button.click();
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  }
});

test("line numbers stay beside their lines when long lines wrap", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  await page.goto("/");
  await editor(page).scrollIntoViewIfNeeded();
  const tops = (selector: string) =>
    page.locator(selector).evaluateAll((items) => items.filter((item) => getComputedStyle(item).visibility !== "hidden").map((item) => Math.round(item.getBoundingClientRect().top)));
  await expect(async () => {
    const lines = await tops(".cm-line");
    const numbers = await tops(".cm-lineNumbers .cm-gutterElement");
    expect(numbers).toHaveLength(lines.length);
    lines.forEach((top, index) => expect(Math.abs(numbers[index] - top)).toBeLessThanOrEqual(1));
  }).toPass({ timeout: 5000 });
});
