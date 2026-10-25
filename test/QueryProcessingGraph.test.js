import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NODE_ENV = "test";
process.env.OPENAI_API_KEY ||= "test-key";
const { pool } = await import("../src/config/dbConfig.js");
const { default: QueryProcessingGraph } = await import(
  "../src/services/QueryProcessingGraph.js"
);

const TABLE = "data_sales_1700000000000";
const metadataRow = {
  id: "d1",
  name: "sales",
  table_name: TABLE,
  row_count: 10,
  primary_metric: "revenue",
  time_column: "order_date",
  columns: [
    { originalName: "Revenue", sqlName: "revenue", dataType: "NUMBER", sqlType: "DECIMAL(15,2)" },
    { originalName: "Region", sqlName: "region", dataType: "CATEGORY", sqlType: "VARCHAR(255)" },
  ],
};

// Silence pipeline logging and stub the DB (metadata load + history insert).
for (const level of ["log", "error"]) console[level] = () => {};
pool.query = async () => ({ rows: [metadataRow], rowCount: 1 });

function buildGraph({ sqlResponses, execute }) {
  const graph = new QueryProcessingGraph();
  const prompts = [];
  let sqlCall = 0;

  graph.llm = {
    invoke: async ([system]) => {
      const prompt = system.content;
      if (prompt.startsWith("You are an intent classifier")) {
        return { content: JSON.stringify({ type: "TOP_N", confidence: 0.9, parameters: { metric: "revenue" } }) };
      }
      if (prompt.startsWith("You are a PostgreSQL query generator")) {
        prompts.push(prompt);
        const r = sqlResponses[Math.min(sqlCall++, sqlResponses.length - 1)];
        return { content: typeof r === "string" ? r : JSON.stringify(r) };
      }
      return { content: "Summary." };
    },
  };
  graph.sqlExecutor = { execute };
  return { graph, prompts };
}

test("a failing query is retried exactly once, with the error fed back", async () => {
  let executions = 0;
  const { graph, prompts } = buildGraph({
    sqlResponses: [{ sql: `SELECT regin FROM ${TABLE} LIMIT 10`, chartType: "bar" }],
    execute: async () => {
      executions++;
      throw new Error('column "regin" does not exist');
    },
  });

  const result = await graph.processQuery("top regions", "d1", "u1");

  assert.equal(result.success, false);
  assert.match(result.error, /regin/);
  assert.equal(prompts.length, 2);
  assert.equal(executions, 2);
  assert.doesNotMatch(prompts[0], /PREVIOUS ATTEMPT FAILED/);
  assert.match(prompts[1], /PREVIOUS ATTEMPT FAILED/);
  assert.match(prompts[1], /column "regin" does not exist/);
});

test("the retry can recover", async () => {
  let executions = 0;
  const { graph } = buildGraph({
    sqlResponses: [
      { sql: `SELECT regin FROM ${TABLE} LIMIT 10`, chartType: "bar" },
      { sql: `SELECT region, SUM(revenue) FROM ${TABLE} GROUP BY 1 LIMIT 10`, chartType: "bar" },
    ],
    execute: async (sql) => {
      executions++;
      if (sql.includes("regin")) throw new Error("bad column");
      return { rows: [["EU", 10]], rowCount: 1 };
    },
  });

  const result = await graph.processQuery("top regions", "d1", "u1");

  assert.equal(result.success, true);
  assert.equal(executions, 2);
  assert.match(result.sql, /SUM\(revenue\)/);
});

test("unparseable SQL output ends in a clean error instead of a crash", async () => {
  let executions = 0;
  const { graph } = buildGraph({
    sqlResponses: ["this is not json"],
    execute: async () => executions++,
  });

  const result = await graph.processQuery("top regions", "d1", "u1");

  assert.equal(result.success, false);
  assert.match(result.error, /Failed to generate query/);
  assert.equal(executions, 0);
});
