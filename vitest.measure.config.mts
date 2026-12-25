import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** `npm run measure`: compares predictions with a real server under load. Takes about a minute. */
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: { include: ["tests/measure/**/*.measure.ts"], testTimeout: 180_000, hookTimeout: 180_000 },
});
