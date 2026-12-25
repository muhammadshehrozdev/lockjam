import { describe, expect, it } from "vitest";
import { blocks, conflicts } from "@/engine/locks";
import { LOCK_MODES } from "@/engine/types";

// Copied from the Postgres manual, table 13.2. Rows and columns are in LOCK_MODES order.
const MANUAL = [
  ".......X",
  "......XX",
  "....XXXX",
  "...XXXXX",
  "..XX.XXX",
  "..XXXXXX",
  ".XXXXXXX",
  "XXXXXXXX",
];

describe("lock conflicts", () => {
  it("matches the table in the Postgres manual", () => {
    const ours = LOCK_MODES.map((a) =>
      LOCK_MODES.map((b) => (conflicts(a, b) ? "X" : ".")).join(""),
    );
    expect(ours).toEqual(MANUAL);
  });

  it("lets reads continue under SHARE but not when an index is locked too", () => {
    expect(blocks({ table: "t", mode: "SHARE" }, "read")).toBe(false);
    expect(blocks({ table: "t", mode: "SHARE" }, "write")).toBe(true);
    expect(blocks({ table: "t", mode: "SHARE", alsoBlocksReads: true }, "read")).toBe(true);
  });
});
