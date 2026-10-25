import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NODE_ENV = "test";
const {
  default: SafeSqlExecutor,
  UnsafeSqlError,
  assertPlanOnlyTouches,
  assertSafeSelect,
} = await import("../src/services/SafeSqlExecutor.js");

const TABLE = "data_sales_1700000000000";

test("allows ordinary analytics queries", () => {
  for (const sql of [
    `SELECT region, SUM(revenue) FROM ${TABLE} GROUP BY 1 ORDER BY 2 DESC LIMIT 10;`,
    `WITH t AS (SELECT * FROM ${TABLE}) SELECT COUNT(*) FROM t LIMIT 1`,
    `SELECT * FROM ${TABLE} WHERE note = 'drop; delete' LIMIT 5`,
    `SELECT * FROM ${TABLE} LIMIT 10 OFFSET 20`,
  ]) {
    assert.doesNotThrow(() => assertSafeSelect(sql), sql);
  }
});

test("rejects writes, multiple statements and dangerous functions", () => {
  for (const sql of [
    `SELECT 1 FROM ${TABLE}; DROP TABLE users`,
    `DELETE FROM ${TABLE}`,
    `WITH x AS (DELETE FROM ${TABLE} RETURNING *) SELECT * FROM x`,
    `TRUNCATE ${TABLE}`,
    `ALTER TABLE ${TABLE} ADD COLUMN x int`,
    `SELECT * INTO copy_tbl FROM ${TABLE}`,
    `SELECT pg_sleep(100) FROM ${TABLE} LIMIT 1`,
    `SELECT query_to_xml('select * from users', true, true, '') LIMIT 1`,
    `SELECT current_setting('server_version') LIMIT 1`,
    `SELECT * FROM ${TABLE} FOR UPDATE LIMIT 1`,
  ]) {
    assert.throws(() => assertSafeSelect(sql), UnsafeSqlError, sql);
  }
});

const scan = (name, schema = "public") => ({
  "Node Type": "Seq Scan",
  "Relation Name": name,
  Schema: schema,
});

test("plan check only lets the dataset table through", () => {
  const ok = [{ Plan: { "Node Type": "Aggregate", Plans: [scan(TABLE)] } }];
  assert.doesNotThrow(() => assertPlanOnlyTouches(ok, TABLE));

  const otherTable = [
    { Plan: { "Node Type": "Hash Join", Plans: [scan(TABLE), scan("users")] } },
  ];
  assert.throws(() => assertPlanOnlyTouches(otherTable, TABLE), /users/);

  const catalog = [{ Plan: scan("pg_authid", "pg_catalog") }];
  assert.throws(() => assertPlanOnlyTouches(catalog, TABLE), /pg_catalog/);

  const series = [
    {
      Plan: {
        "Node Type": "Hash Join",
        Plans: [
          { "Node Type": "Function Scan", "Function Name": "generate_series" },
          scan(TABLE),
        ],
      },
    },
  ];
  assert.doesNotThrow(() => assertPlanOnlyTouches(series, TABLE));
});

function fakePool(plan) {
  const calls = [];
  const client = {
    query: async (q) => {
      const text = typeof q === "string" ? q : q.text;
      calls.push(q);
      if (text.startsWith("EXPLAIN")) return { rows: [{ "QUERY PLAN": plan }] };
      return { rows: [[42]], rowCount: 1 };
    },
    release: () => calls.push("release"),
  };
  return { calls, connect: async () => client };
}

test("runs inside a read-only transaction with a timeout", async () => {
  const db = fakePool([{ Plan: scan(TABLE) }]);
  const result = await new SafeSqlExecutor(db).execute(
    `SELECT COUNT(*) FROM ${TABLE} LIMIT 1`,
    TABLE,
  );

  assert.deepEqual(result.rows, [[42]]);
  assert.equal(db.calls[0], "BEGIN READ ONLY");
  assert.match(db.calls[1], /SET LOCAL statement_timeout/);
  assert.equal(db.calls[3].queryMode, "extended"); // Postgres rejects multi-statement
  assert.equal(db.calls[4], "COMMIT");
  assert.equal(db.calls.at(-1), "release");
});

test("rolls back and never runs a query that reads another table", async () => {
  const db = fakePool([{ Plan: scan("refresh_tokens") }]);
  await assert.rejects(
    new SafeSqlExecutor(db).execute(`SELECT * FROM ${TABLE} LIMIT 1`, TABLE),
    UnsafeSqlError,
  );
  assert.ok(db.calls.includes("ROLLBACK"));
  assert.equal(db.calls.filter((c) => c.rowMode === "array").length, 0);
});
