import { aiPool } from "../config/dbConfig.js";

// Runs SQL written by the LLM. Layers, cheapest first:
//   1. text checks: one statement, SELECT/WITH only, no write keywords or
//      dangerous functions
//   2. EXPLAIN the query and reject it if the plan reads any table other than
//      the dataset's own table (catches subqueries, CTEs, pg_catalog...)
//   3. run inside a READ ONLY transaction with a statement_timeout, using the
//      extended protocol so Postgres itself refuses multiple statements
//   4. (when configured) as a login role that can only SELECT data tables

const STATEMENT_TIMEOUT_MS = 10_000;

const FORBIDDEN_KEYWORDS =
  /\b(insert|update|delete|merge|drop|alter|truncate|create|grant|revoke|copy|call|do|execute|prepare|deallocate|lock|vacuum|reindex|cluster|refresh|listen|notify|set|reset|into)\b/i;

// Functions that can read files, other tables (query_to_xml runs arbitrary
// SQL) or server settings, which the plan check alone wouldn't see.
const FORBIDDEN_FUNCTIONS =
  /\b(pg_\w+|lo_\w+|dblink\w*|query_to_\w+|table_to_\w+|cursor_to_\w+|schema_to_\w+|database_to_\w+|set_config|current_setting|txid_\w+|version)\s*\(/i;

const ALLOWED_FUNCTION_SCANS = new Set(["generate_series", "unnest"]);

export class UnsafeSqlError extends Error {}

// Blank out comments and quoted text so the checks only look at real SQL.
function stripLiterals(sql) {
  return sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
}

export function assertSafeSelect(sql) {
  if (typeof sql !== "string" || !sql.trim()) {
    throw new UnsafeSqlError("Empty SQL");
  }

  const text = sql.trim().replace(/;\s*$/, "");
  const bare = stripLiterals(text);

  if (bare.includes(";")) {
    throw new UnsafeSqlError("Only a single statement is allowed");
  }
  if (!/^\s*(select|with)\b/i.test(bare)) {
    throw new UnsafeSqlError("Only SELECT queries are allowed");
  }
  if (bare.includes("$$")) {
    throw new UnsafeSqlError("Dollar-quoted strings are not allowed");
  }

  const keyword = bare.match(FORBIDDEN_KEYWORDS);
  if (keyword) {
    throw new UnsafeSqlError(`Forbidden SQL keyword: ${keyword[1].toUpperCase()}`);
  }
  const fn = bare.match(FORBIDDEN_FUNCTIONS);
  if (fn) {
    throw new UnsafeSqlError(`Forbidden SQL function: ${fn[1]}`);
  }

  return text;
}

// Walk an EXPLAIN (FORMAT JSON) plan and list every relation / function it scans.
export function collectPlanTargets(plan, out = { relations: [], functions: [] }) {
  if (!plan || typeof plan !== "object") return out;

  if (plan["Relation Name"]) {
    out.relations.push({ schema: plan.Schema, name: plan["Relation Name"] });
  }
  if (plan["Node Type"] === "Function Scan") {
    out.functions.push(plan["Function Name"] ?? null);
  }
  for (const child of plan.Plans || []) collectPlanTargets(child, out);
  return out;
}

export function assertPlanOnlyTouches(explainRows, tableName) {
  const root = explainRows?.[0]?.Plan;
  if (!root) throw new UnsafeSqlError("Could not inspect the query plan");

  const { relations, functions } = collectPlanTargets(root);

  for (const rel of relations) {
    const schemaOk = !rel.schema || rel.schema === "public";
    if (!schemaOk || rel.name !== tableName) {
      throw new UnsafeSqlError(
        `Query may only read from ${tableName} (found ${rel.schema ? `${rel.schema}.` : ""}${rel.name})`,
      );
    }
  }
  for (const fn of functions) {
    if (!ALLOWED_FUNCTION_SCANS.has(fn)) {
      throw new UnsafeSqlError(`Function not allowed in FROM: ${fn ?? "unknown"}`);
    }
  }
}

class SafeSqlExecutor {
  constructor(db = aiPool) {
    this.db = db;
  }

  async execute(sql, tableName) {
    const text = assertSafeSelect(sql);
    const client = await this.db.connect();

    try {
      await client.query("BEGIN READ ONLY");
      await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);

      const explain = await client.query({
        text: `EXPLAIN (VERBOSE, FORMAT JSON) ${text}`,
        queryMode: "extended",
      });
      assertPlanOnlyTouches(explain.rows[0]["QUERY PLAN"], tableName);

      const result = await client.query({
        text,
        rowMode: "array",
        queryMode: "extended",
      });

      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}

export default SafeSqlExecutor;
