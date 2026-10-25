import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NODE_ENV = "test";
const { default: SimpleQueryMatcher } = await import(
  "../src/services/SimpleQueryMatcher.js"
);

// Shape pg returns from dataset_metadata_view: columns already parsed to an array
const metadata = {
  table_name: "data_sales_1700000000000",
  columns: [
    { originalName: "Revenue", sqlName: "revenue", dataType: "NUMBER" },
    { originalName: "Region", sqlName: "region", dataType: "CATEGORY" },
    { originalName: "Order Date", sqlName: "order_date", dataType: "DATE" },
  ],
};

function fakeDb(value = "1234.50") {
  const calls = [];
  return {
    calls,
    query: async (config) => {
      calls.push(config);
      return { rows: [[value]], rowCount: 1 };
    },
  };
}

test("answers a bare total without the LLM", async () => {
  const db = fakeDb();
  const result = await new SimpleQueryMatcher(db).match("total revenue", metadata);

  assert.equal(result.success, true);
  assert.equal(result.sql, "SELECT SUM(revenue) AS result FROM data_sales_1700000000000");
  assert.deepEqual(result.data, [["1234.50"]]);
  assert.equal(result.chart.type, "metric");
  assert.equal(db.calls[0].rowMode, "array");
});

test("accepts pre-parsed and string columns alike", async () => {
  const asString = { ...metadata, columns: JSON.stringify(metadata.columns) };
  const result = await new SimpleQueryMatcher(fakeDb()).match("avg revenue", asString);
  assert.match(result.sql, /AVG\(revenue\)/);
});

test("handles lead-ins and question marks", async () => {
  const matcher = new SimpleQueryMatcher(fakeDb());
  for (const q of ["What is the total revenue?", "what's the max revenue", "number of region"]) {
    assert.ok(await matcher.match(q, metadata), q);
  }
});

test("leaves anything more complex to the AI pipeline", async () => {
  const db = fakeDb();
  const matcher = new SimpleQueryMatcher(db);
  for (const q of [
    "total revenue by region",
    "average revenue last month",
    "top 10 regions by revenue",
  ]) {
    assert.equal(await matcher.match(q, metadata), null, q);
  }
  assert.equal(db.calls.length, 0);
});

test("refuses numeric aggregates on non-numeric columns", async () => {
  const matcher = new SimpleQueryMatcher(fakeDb());
  assert.equal(await matcher.match("total region", metadata), null);
  assert.match((await matcher.match("count region", metadata)).sql, /COUNT\(region\)/);
});

test("copes with a dataset that has no column rows", async () => {
  const empty = { table_name: "t", columns: [{ originalName: null, sqlName: null }] };
  assert.equal(await new SimpleQueryMatcher(fakeDb()).match("total revenue", empty), null);
});
