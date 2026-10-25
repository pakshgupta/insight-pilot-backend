import { pool } from "../config/dbConfig.js";

// Optional lead-in such as "what is the" / "what's"
const LEAD = String.raw`^(?:what(?:'s| is)\s+(?:the\s+)?)?`;
// Anchored at the end too, so "total revenue by region" is NOT treated as a
// bare total and falls through to the AI pipeline instead.
const TAIL = String.raw`(?:\s+of)?\s+(\w+)\s*\??$`;

const AGG_LABELS = {
  SUM: "Total",
  AVG: "Average",
  COUNT: "Count of",
  MIN: "Minimum",
  MAX: "Maximum",
};

class SimpleQueryMatcher {
  constructor(db = pool) {
    this.db = db;
    this.patterns = [
      { regex: new RegExp(`${LEAD}(?:total|sum)${TAIL}`, "i"), agg: "SUM" },
      {
        regex: new RegExp(`${LEAD}(?:average|avg|mean)${TAIL}`, "i"),
        agg: "AVG",
      },
      {
        regex: new RegExp(`${LEAD}(?:count|number)${TAIL}`, "i"),
        agg: "COUNT",
      },
      { regex: new RegExp(`${LEAD}(?:min|minimum)${TAIL}`, "i"), agg: "MIN" },
      { regex: new RegExp(`${LEAD}(?:max|maximum)${TAIL}`, "i"), agg: "MAX" },
    ];
  }

  async match(query, metadata) {
    if (!metadata?.table_name || typeof query !== "string") return null;

    for (const pattern of this.patterns) {
      const match = query.trim().match(pattern.regex);
      if (match) {
        const column = this.findColumn(match[1], metadata, pattern.agg);

        if (column) {
          return await this.executeSimpleQuery(
            pattern.agg,
            column,
            metadata.table_name,
            query,
          );
        }
      }
    }
    return null;
  }

  // pg already parses the view's json_agg column into an array; accept a
  // string too in case metadata came from somewhere else (e.g. the cache).
  getColumns(metadata) {
    const raw = metadata.columns;
    const columns = typeof raw === "string" ? JSON.parse(raw) : raw;
    // A dataset with no column rows yields [null-filled object] from the LEFT JOIN
    return Array.isArray(columns) ? columns.filter((c) => c?.sqlName) : [];
  }

  findColumn(name, metadata, agg) {
    const needle = name.toLowerCase();
    // SUM/AVG/MIN/MAX only make sense on numbers; COUNT works on anything
    const candidates = this.getColumns(metadata).filter(
      (c) => agg === "COUNT" || c.dataType === "NUMBER",
    );

    return (
      candidates.find(
        (c) =>
          c.sqlName === needle || c.originalName?.toLowerCase() === needle,
      ) ||
      candidates.find(
        (c) =>
          c.originalName?.toLowerCase().includes(needle) ||
          c.sqlName.includes(needle),
      ) ||
      null
    );
  }

  async executeSimpleQuery(agg, column, tableName, query) {
    // Identifiers come from our own schema analysis (sanitised to [a-z0-9_])
    const sql = `SELECT ${agg}(${column.sqlName}) AS result FROM ${tableName}`;
    const startTime = Date.now();
    // Array rows ([[value]]) are the shape the frontend reads metric answers from
    const result = await this.db.query({ text: sql, rowMode: "array" });
    const value = result.rows[0]?.[0] ?? null;

    return {
      success: true,
      fast_path: true,
      query,
      sql,
      data: result.rows,
      chart: {
        type: "metric",
        value,
      },
      summary: `${AGG_LABELS[agg]} ${column.originalName}: ${value ?? "no data"}.`,
      executionTime: Date.now() - startTime,
      rowCount: result.rowCount,
      executionFlow: [],
    };
  }
}

export default SimpleQueryMatcher;
