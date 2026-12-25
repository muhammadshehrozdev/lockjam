// The browser downloads the Postgres parser from /libpg-query.wasm.
import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("public", { recursive: true });
copyFileSync("node_modules/libpg-query/wasm/libpg-query.wasm", "public/libpg-query.wasm");
