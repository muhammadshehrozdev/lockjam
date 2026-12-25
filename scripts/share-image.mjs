// Retakes the picture that is shown when the link is shared.
// Usage: npm run build, npm start, then: node scripts/share-image.mjs
import { chromium } from "@playwright/test";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, reducedMotion: "reduce" });
await page.goto(process.argv[2] ?? "http://localhost:3000");
await page.evaluate(() => document.fonts.ready);
const player = page.getByRole("slider", { name: "Moment in the migration" });
const box = await player.boundingBox();
await page.mouse.click(box.x + box.width * 0.42, box.y + box.height / 2);
await page.evaluate(() => document.activeElement?.blur());
await page.screenshot({ path: "src/app/opengraph-image.png" });
await browser.close();
