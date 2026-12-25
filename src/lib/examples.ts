import { DEFAULT_SETTINGS, type Settings } from "@/engine";

export interface Example {
  id: string;
  name: string;
  sql: string;
  settings?: Partial<Settings>;
}

export const EXAMPLES: Example[] = [
  {
    id: "index",
    name: "Add an index",
    sql: "-- Speed up the customer page\nCREATE INDEX idx_orders_customer ON orders (customer_id);\n",
  },
  {
    id: "instant",
    name: "An “instant” change",
    sql: "-- Takes 20 ms on its own. A 20 second report is running, though.\nALTER TABLE orders ADD COLUMN gift_note text;\n",
    settings: { slowestQuerySeconds: 20 },
  },
  {
    id: "type",
    name: "Change a column type",
    sql: "-- The ids are about to run out\nALTER TABLE orders ALTER COLUMN customer_id TYPE bigint;\n",
  },
  {
    id: "foreign-key",
    name: "Add a foreign key",
    sql: "ALTER TABLE orders\n  ADD CONSTRAINT orders_customer_fkey\n  FOREIGN KEY (customer_id) REFERENCES customers (id);\n",
    settings: {
      profiles: {
        orders: { rows: 100_000_000, readsPerSecond: 200, writesPerSecond: 50 },
        customers: { rows: 5_000_000, readsPerSecond: 500, writesPerSecond: 20 },
      },
    },
  },
  {
    id: "backfill",
    name: "Add and fill a column",
    sql: "BEGIN;\n\nALTER TABLE orders ADD COLUMN total_cents bigint;\nUPDATE orders SET total_cents = total * 100;\n\nCOMMIT;\n",
    settings: { profiles: { orders: { rows: 5_000_000, readsPerSecond: 200, writesPerSecond: 50 } } },
  },
  {
    id: "not-null",
    name: "Make a column required",
    sql: "ALTER TABLE orders ALTER COLUMN customer_id SET NOT NULL;\n",
    settings: { profiles: { orders: { rows: 100_000_000, readsPerSecond: 200, writesPerSecond: 50 } } },
  },
];

export const DEFAULT_EXAMPLE = EXAMPLES[0];

export const settingsFor = (example: Example): Settings => ({ ...DEFAULT_SETTINGS, ...example.settings });
