import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertDataTable,
  concentration,
  contributionDrivers,
  formatPct,
  formatValue,
  generateFindings,
  healthScore,
  pickGranularity,
  recordStatus,
  selectColumns,
  selectComparison,
  standoutSegment,
  strongestCorrelation,
  trailingStreak,
} from "../src/services/FindingsEngine.js";

const month = (m) => new Date(Date.UTC(2024, m, 1));

test("granularity follows the date span", () => {
  assert.equal(pickGranularity(20), "day");
  assert.equal(pickGranularity(120), "week");
  assert.equal(pickGranularity(365), "month");
  assert.equal(pickGranularity(2000), "quarter");
});

test("a partial final month is skipped instead of reported as a crash", () => {
  const series = [
    { period: month(0), total: 100 },
    { period: month(1), total: 120 },
    { period: month(2), total: 30 }, // data stops on Mar 5
  ];
  const cmp = selectComparison(series, "month", new Date(Date.UTC(2024, 2, 5)));
  assert.equal(cmp.partialSkipped, true);
  assert.equal(cmp.current.total, 120);
  assert.equal(cmp.previous.total, 100);
  assert.ok(Math.abs(cmp.change - 0.2) < 1e-9);
});

test("a complete final month is compared directly", () => {
  const series = [
    { period: month(0), total: 100 },
    { period: month(1), total: 120 },
    { period: month(2), total: 90 },
  ];
  const cmp = selectComparison(series, "month", new Date(Date.UTC(2024, 2, 31)));
  assert.equal(cmp.partialSkipped, false);
  assert.equal(cmp.current.total, 90);
});

test("drivers attribute the change to segments", () => {
  const d = contributionDrivers(
    [
      { segment: "North", current: 200, previous: 100 },
      { segment: "South", current: 80, previous: 100 },
      { segment: "East", current: 50, previous: 50 },
    ],
    80,
  );
  assert.equal(d.up[0].segment, "North");
  assert.equal(d.down[0].segment, "South");
  assert.equal(d.up[0].shareOfChange, 100 / 80);
  assert.equal(d.all.length, 2, "unchanged segments are dropped");
});

test("concentration finds the 80% cut", () => {
  const c = concentration([
    { segment: "A", total: 700 },
    { segment: "B", total: 150 },
    { segment: "C", total: 50 },
    { segment: "D", total: 50 },
    { segment: "E", total: 50 },
  ]);
  assert.equal(c.to80, 2);
  assert.equal(c.top.segment, "A");
  assert.equal(c.top.share, 0.7);
  assert.equal(c.isConcentrated, false); // 2/5 = 40% of segments
});

test("streaks and records", () => {
  const s = [10, 12, 15, 19, 25].map((total, i) => ({ period: month(i), total }));
  assert.deepEqual(trailingStreak(s), { direction: 1, count: 4 });
  assert.equal(recordStatus(s), "high");
});

test("correlation ignores weak and identical pairs", () => {
  assert.equal(strongestCorrelation({ "a|b": 0.3 }), null);
  assert.equal(strongestCorrelation({ "a|b": 1 }), null);
  assert.deepEqual(strongestCorrelation({ "a|b": 0.6, "a|c": -0.9 }), { a: "a", b: "c", r: -0.9 });
});

test("standout segment needs a real gap and volume", () => {
  assert.equal(standoutSegment([{ segment: "x", avg: 110, n: 50 }], 100), null);
  assert.equal(standoutSegment([{ segment: "x", avg: 300, n: 2 }], 100), null);
  assert.equal(standoutSegment([{ segment: "x", avg: 300, n: 20 }], 100).segment, "x");
});

test("formatting", () => {
  assert.equal(formatValue(1234567, { monetary: true }), "$1.2M");
  assert.equal(formatValue(-42.5), "-42.5");
  assert.equal(formatPct(0.123), "+12%");
  assert.equal(formatPct(-0.034), "-3.4%");
});

test("health score penalises gaps and duplicates", () => {
  const clean = healthScore({ columns: [{ null_percentage: 0, distinct_count: 5 }], duplicates: 0, rowCount: 100 });
  const messy = healthScore({ columns: [{ null_percentage: 40, distinct_count: 5 }], duplicates: 10, rowCount: 100 });
  assert.equal(clean.score, 100);
  assert.equal(messy.score, 50);
});

test("table names are validated before interpolation", () => {
  assert.equal(assertDataTable("data_sales_123"), "data_sales_123");
  assert.throws(() => assertDataTable("users; drop table x"));
});

// ── End to end with a fake database ─────────────────────────────────────────

const dataset = {
  id: "d1",
  table_name: "data_sales_1",
  row_count: 600,
  primary_metric: "Revenue",
  time_column: "Order Date",
};
const columns = [
  { original_name: "Order Date", sql_name: "order_date", data_type: "DATE", null_percentage: 0 },
  { original_name: "Region", sql_name: "region", data_type: "CATEGORY", null_percentage: 0, statistics: { uniqueCount: 4 } },
  { original_name: "Revenue", sql_name: "revenue", data_type: "NUMBER", semantic_role: "revenue", null_percentage: 0, statistics: { isMonetary: true } },
  { original_name: "Units", sql_name: "units", data_type: "NUMBER", null_percentage: 25 },
  { original_name: "Customer ID", sql_name: "customer_id", data_type: "NUMBER", null_percentage: 0 },
];

function fakeDb() {
  const seen = [];
  return {
    seen,
    async query(sql) {
      seen.push(sql);
      if (/MIN\(.*MAX\(/s.test(sql)) return { rows: [{ min: month(0), max: new Date(Date.UTC(2024, 5, 30)) }] };
      if (/DATE_TRUNC\(\$1.*GROUP BY 1 ORDER BY 1/s.test(sql)) {
        return { rows: [100, 110, 120, 130, 150, 200].map((total, i) => ({ period: month(i), total })) };
      }
      if (/FILTER/.test(sql)) {
        return {
          rows: [
            { segment: "North", current: 120, previous: 80 },
            { segment: "South", current: 50, previous: 45 },
            { segment: "West", current: 30, previous: 25 },
          ],
        };
      }
      if (/AVG\("revenue"\) AS avg FROM/.test(sql) && !/GROUP BY/.test(sql)) return { rows: [{ avg: 100 }] };
      if (/GROUP BY 1 ORDER BY 2 DESC/.test(sql)) {
        return {
          rows: [
            { segment: "North", total: 600, n: 300, avg: 200 },
            { segment: "South", total: 200, n: 150, avg: 60 },
            { segment: "West", total: 150, n: 100, avg: 70 },
            { segment: "East", total: 50, n: 50, avg: 40 },
          ],
        };
      }
      if (/corr\(/.test(sql)) return { rows: [{ c_0_1: 0.82 }] };
      if (/COUNT\(DISTINCT t\.\*\)/.test(sql)) return { rows: [{ dupes: 3 }] };
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
}

test("generateFindings tells the period, driver and concentration story", async () => {
  const db = fakeDb();
  const { findings, context } = await generateFindings(db, dataset, columns);
  const ids = findings.map((f) => f.id);

  assert.equal(context.granularity, "month");
  assert.equal(findings[0].id, "period-change", "the headline change ranks first");
  assert.match(findings[0].title, /Revenue rose 33% in June 2024/);
  assert.ok(ids.includes("driver-region"));
  assert.match(findings.find((f) => f.id === "driver-region").title, /^North drove/);
  assert.ok(ids.includes("record") || ids.includes("streak"));
  assert.ok(ids.includes("concentration-region"));
  assert.ok(ids.includes("correlation"));
  assert.ok(ids.includes("quality"));
  assert.ok(findings.every((f) => typeof f.ask === "string" && f.ask.length > 0));

  // Customer ID is an identifier, not a measure: it must not be correlated.
  assert.ok(!db.seen.some((s) => /corr\([^)]*customer_id/.test(s)));
});

test("a failing query skips that finding instead of failing the request", async () => {
  const db = fakeDb();
  const original = db.query.bind(db);
  db.query = async (sql, p) => {
    if (/corr\(/.test(sql)) throw new Error("boom");
    return original(sql, p);
  };
  const { findings } = await generateFindings(db, dataset, columns);
  assert.ok(!findings.some((f) => f.id === "correlation"));
  assert.ok(findings.length > 3);
});

test("selectColumns falls back sensibly without stored hints", () => {
  const sel = selectColumns({ primary_metric: null, time_column: null }, columns);
  assert.equal(sel.metric.sql_name, "revenue");
  assert.equal(sel.time.sql_name, "order_date");
  assert.deepEqual(sel.dimensions.map((d) => d.sql_name), ["region"]);
});
