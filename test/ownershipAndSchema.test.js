import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NODE_ENV = "test";
const { pool } = await import("../src/config/dbConfig.js");
const { requireDatasetOwner } = await import("../src/middlewares/datasetOwner.js");
const { default: SchemaAnalyzer } = await import("../src/services/SchemaAnalyser.js");

const OWNER = "11111111-1111-4111-8111-111111111111";
const DATASET = "22222222-2222-4222-8222-222222222222";

// Fake datasets table: one dataset owned by OWNER.
pool.query = async (_sql, [id, userId]) =>
  id === DATASET && userId === OWNER
    ? { rowCount: 1, rows: [{ id, table_name: "data_x_1" }] }
    : { rowCount: 0, rows: [] };

function run(req) {
  return new Promise((resolve) => {
    requireDatasetOwner(req, {}, (err) => resolve({ err, req }));
  });
}

test("owner gets through with the dataset attached", async () => {
  const { err, req } = await run({ params: { id: DATASET }, user: { user_id: OWNER } });
  assert.equal(err, undefined);
  assert.equal(req.dataset.table_name, "data_x_1");
});

test("another user gets 404 for the same dataset", async () => {
  const { err } = await run({
    params: { datasetId: DATASET },
    user: { user_id: "33333333-3333-4333-8333-333333333333" },
  });
  assert.equal(err.statusCode, 404);
});

test("datasetId in the body (/ask) is checked too", async () => {
  const { err } = await run({ params: {}, body: { datasetId: "not-a-uuid" }, user: { user_id: OWNER } });
  assert.equal(err.statusCode, 404);
  const missing = await run({ params: {}, body: {}, user: { user_id: OWNER } });
  assert.equal(missing.err.statusCode, 400);
});

test("column names are valid, non-reserved and unique", () => {
  const analyzer = new SchemaAnalyzer();
  const used = new Set();
  const names = ["Order", "Group", "2023 Sales", "", "Customer Name", "customer_name", "OrderID", "update"].map(
    (h) => analyzer.toSqlIdentifier(h, used),
  );
  assert.deepEqual(names, [
    "order_col",
    "group_col",
    "c_2023_sales",
    "unnamed_column",
    "customer_name",
    "customer_name_2",
    "order_id",
    "update_col",
  ]);
});
