import Papa from "papaparse";
import { pool } from "../config/dbConfig.js";
import {
  assertDataTable,
  distinctOf,
  generateFindings,
  healthScore,
  quoteIdent,
} from "../services/FindingsEngine.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";

// Every handler here runs after requireDatasetOwner, so req.dataset is the
// caller's own dataset ({ id, table_name }). Uploaded datasets never change
// after upload, which makes findings and profiles safe to memoize.

const MAX_PAGE_SIZE = 200;
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX = 200;
const memo = new Map();

async function remember(key, compute) {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const value = await compute();
  memo.set(key, { at: Date.now(), value });
  if (memo.size > CACHE_MAX) memo.delete(memo.keys().next().value);
  return value;
}

const forget = (datasetId) => {
  for (const key of memo.keys()) if (key.endsWith(`:${datasetId}`)) memo.delete(key);
};

async function loadDataset(datasetId) {
  const [ds, cols] = await Promise.all([
    pool.query(
      `SELECT id, name, table_name, row_count, primary_metric, time_column, dataset_type
         FROM datasets WHERE id = $1`,
      [datasetId],
    ),
    pool.query(
      `SELECT original_name, sql_name, position, data_type, semantic_role,
              null_count, null_percentage, distinct_count, statistics, sample_values
         FROM dataset_columns WHERE dataset_id = $1 ORDER BY position`,
      [datasetId],
    ),
  ]);
  if (!ds.rows[0]) throw new ApiError(404, "Dataset not found");
  return { dataset: ds.rows[0], columns: cols.rows };
}

const countDuplicates = async (table) => {
  const res = await pool.query(
    `SELECT COUNT(*) - COUNT(DISTINCT t.*) AS dupes FROM ${assertDataTable(table)} t`,
  );
  return Number(res.rows[0]?.dupes) || 0;
};

/** GET /files/datasets/:id/findings */
export const getFindings = asyncHandler(async (req, res) => {
  const id = req.dataset.id;
  const result = await remember(`findings:${id}`, async () => {
    const { dataset, columns } = await loadDataset(id);
    return generateFindings(pool, dataset, columns);
  });
  res.json(new ApiResponse(200, result, "Findings generated"));
});

/** GET /files/datasets/:id/profile */
export const getProfile = asyncHandler(async (req, res) => {
  const id = req.dataset.id;
  const result = await remember(`profile:${id}`, async () => {
    const { dataset, columns } = await loadDataset(id);
    const duplicates = await countDuplicates(dataset.table_name).catch(() => 0);
    const rowCount = Number(dataset.row_count) || 0;

    return {
      rowCount,
      duplicates,
      health: healthScore({ columns, duplicates, rowCount }),
      primaryMetric: dataset.primary_metric,
      timeColumn: dataset.time_column,
      datasetType: dataset.dataset_type,
      columns: columns.map((c) => ({
        name: c.original_name,
        sqlName: c.sql_name,
        type: c.data_type,
        role: c.semantic_role,
        nullCount: Number(c.null_count) || 0,
        nullPercentage: Number(c.null_percentage) || 0,
        distinct: distinctOf(c),
        stats: c.statistics || {},
        samples: c.sample_values || [],
      })),
    };
  });
  res.json(new ApiResponse(200, result, "Profile loaded"));
});

/**
 * GET /files/datasets/:id/rows?page=1&pageSize=50&sort=col&dir=asc&q=text
 * Sort column is checked against the dataset's own columns, never interpolated
 * from user input directly.
 */
export const getRows = asyncHandler(async (req, res) => {
  const table = assertDataTable(req.dataset.table_name);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 50, 1), MAX_PAGE_SIZE);
  const dir = String(req.query.dir).toLowerCase() === "desc" ? "DESC" : "ASC";
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";

  const cols = await pool.query(
    `SELECT original_name, sql_name, data_type FROM dataset_columns
      WHERE dataset_id = $1 ORDER BY position`,
    [req.dataset.id],
  );
  const columns = cols.rows;
  const sortCol = columns.find((c) => c.sql_name === req.query.sort);

  const params = [];
  let where = "";
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    where = `WHERE t::text ILIKE $${params.length}`;
  }
  const order = sortCol ? `ORDER BY ${quoteIdent(sortCol.sql_name)} ${dir} NULLS LAST` : "";

  const [countRes, dataRes] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS n FROM ${table} t ${where}`, params),
    pool.query(
      `SELECT * FROM ${table} t ${where} ${order}
        LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      params,
    ),
  ]);

  res.json(
    new ApiResponse(
      200,
      {
        columns: columns.map((c) => ({ name: c.original_name, key: c.sql_name, type: c.data_type })),
        rows: dataRes.rows,
        total: countRes.rows[0].n,
        page,
        pageSize,
      },
      "Rows loaded",
    ),
  );
});

const cellForCsv = (value) => {
  if (value instanceof Date) return value.toISOString().split("T")[0];
  return value;
};

/** GET /files/datasets/:id/export — the full table as CSV, original headers. */
export const exportCsv = asyncHandler(async (req, res) => {
  const table = assertDataTable(req.dataset.table_name);
  const [cols, meta] = await Promise.all([
    pool.query(
      `SELECT original_name, sql_name FROM dataset_columns WHERE dataset_id = $1 ORDER BY position`,
      [req.dataset.id],
    ),
    pool.query(`SELECT name FROM datasets WHERE id = $1`, [req.dataset.id]),
  ]);
  const data = await pool.query(`SELECT * FROM ${table}`);

  const csv = Papa.unparse({
    fields: cols.rows.map((c) => c.original_name),
    data: data.rows.map((row) => cols.rows.map((c) => cellForCsv(row[c.sql_name]))),
  });

  const filename = `${(meta.rows[0]?.name || "dataset").replace(/[^\w.-]+/g, "_")}.csv`;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(csv);
});

/** PATCH /files/datasets/:id  { name } */
export const renameDataset = asyncHandler(async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!name || name.length > 120) {
    throw new ApiError(400, "Name must be 1–120 characters");
  }
  const result = await pool.query(
    `UPDATE datasets SET name = $1, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2 AND user_id = $3 RETURNING id, name`,
    [name, req.dataset.id, req.user.user_id],
  );
  res.json(new ApiResponse(200, result.rows[0], "Dataset renamed"));
});

/** DELETE /files/datasets/:id — drops the data table and all metadata. */
export const deleteDataset = asyncHandler(async (req, res) => {
  const table = assertDataTable(req.dataset.table_name);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // dataset_columns, insights and query_history cascade from datasets.
    await client.query(`DELETE FROM datasets WHERE id = $1 AND user_id = $2`, [
      req.dataset.id,
      req.user.user_id,
    ]);
    await client.query(`DROP TABLE IF EXISTS ${table}`);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  forget(req.dataset.id);
  res.json(new ApiResponse(200, { id: req.dataset.id }, "Dataset deleted"));
});
