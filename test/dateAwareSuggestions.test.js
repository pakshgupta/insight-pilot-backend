import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NODE_ENV = "test";
process.env.OPENAI_API_KEY ||= "test-key";
const { generateSuggestions } = await import("../src/services/QuerySuggestions.js");
const { pool } = await import("../src/config/dbConfig.js");
const { default: QueryProcessingGraph } = await import(
  "../src/services/QueryProcessingGraph.js"
);
const { default: SchemaAnalyzer } = await import("../src/services/SchemaAnalyser.js");

const isoDaysAgo = (n) =>
  new Date(Date.now() - n * 86_400_000).toISOString().split("T")[0];

function techStore(min, max) {
  return {
    table_name: "data_tech_store_1700000000000",
    primary_metric: "total_amount",
    time_column: "order_date",
    columns: [
      { originalName: "order_date", sqlName: "order_date", dataType: "DATE", statistics: { min, max } },
      { originalName: "total_amount", sqlName: "total_amount", dataType: "NUMBER", sqlType: "DECIMAL(15,2)" },
      { originalName: "region", sqlName: "region", dataType: "CATEGORY", statistics: { uniqueCount: 4 } },
    ],
  };
}

const trends = (metadata) =>
  generateSuggestions(metadata).find((s) => s.category === "Trends").queries;

test("historical data gets suggestions inside its own date range", () => {
  const queries = trends(techStore("2024-01-01", "2024-12-31"));

  assert.deepEqual(queries, [
    "Show monthly total_amount trend for 2024",
    "Compare total_amount in December 2024 vs November 2024",
    "Show daily total_amount in December 2024",
  ]);
  assert.ok(queries.every((q) => !/last 7 days|this month|this year/i.test(q)));
});

test("multi-year data names the span, and skips a comparison it can't make", () => {
  assert.equal(trends(techStore("2022-03-01", "2024-06-30"))[0], "Show monthly total_amount trend for 2022 to 2024");

  const oneMonth = trends(techStore("2024-12-03", "2024-12-31"));
  assert.ok(oneMonth.every((q) => !/Compare/.test(q)), oneMonth.join(" | "));
  assert.match(oneMonth[0], /from Dec 3, 2024 to Dec 31, 2024/);
});

test("data that runs up to today keeps relative phrasing", () => {
  const queries = trends(techStore(isoDaysAgo(400), isoDaysAgo(1)));
  assert.match(queries[0], /last 7 days/);
});

test("missing date stats fall back to range-free wording", () => {
  const metadata = techStore(null, null);
  assert.deepEqual(trends(metadata), ["Show total_amount trend over time", "Show monthly total_amount"]);
});

test("SQL prompt anchors relative dates to the newest date in the data", async () => {
  for (const level of ["log", "error"]) console[level] = () => {};
  pool.query = async () => ({ rows: [{ id: "d1", row_count: 10, ...techStore("2024-01-01", "2024-12-31") }], rowCount: 1 });

  const graph = new QueryProcessingGraph();
  let sqlPrompt = "";
  graph.llm = {
    invoke: async ([system]) => {
      if (system.content.startsWith("You are an intent classifier")) {
        return { content: JSON.stringify({ type: "TIME_SERIES", confidence: 0.9, parameters: { metric: "total_amount" } }) };
      }
      if (system.content.startsWith("You are a PostgreSQL")) {
        sqlPrompt = system.content;
        return { content: JSON.stringify({ sql: "SELECT 1 FROM data_tech_store_1700000000000 LIMIT 1", chartType: "line" }) };
      }
      return { content: "ok" };
    },
  };
  graph.sqlExecutor = { execute: async () => ({ rows: [], rowCount: 0 }) };

  const result = await graph.processQuery("total_amount trend for last 7 days", "d1", "u1");

  assert.match(sqlPrompt, /Data covers 2024-01-01 to 2024-12-31/);
  assert.match(sqlPrompt, /relative\s+to DATE '2024-12-31'/);
  // An empty result tells the user which dates exist instead of a bare "no data"
  assert.match(result.summary, /covers Jan 1, 2024 to Dec 31, 2024/);
});

test("a per-unit price no longer beats a real total as the primary metric", () => {
  const analyzer = new SchemaAnalyzer();
  const columns = {
    "Unit Price": { type: "NUMBER", semanticRole: "revenue", sum: 900_000 },
    "Total Amount": { type: "NUMBER", semanticRole: "revenue", sum: 500_000 },
    Quantity: { type: "NUMBER", semanticRole: "quantity", sum: 2_000 },
  };
  assert.equal(analyzer.detectPrimaryMetric(columns), "Total Amount");

  // With only price-like columns it still picks one (largest sum wins ties)
  delete columns["Total Amount"];
  columns["Cost"] = { type: "NUMBER", semanticRole: "revenue", sum: 100 };
  assert.equal(analyzer.detectPrimaryMetric(columns), "Cost");
});
