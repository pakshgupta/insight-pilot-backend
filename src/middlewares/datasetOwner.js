import { pool } from "../config/dbConfig.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value) =>
  typeof value === "string" && UUID_RE.test(value);

// Loads the dataset named in the URL (or body, for /ask) and only lets the
// request through if it belongs to the logged-in user. Answers 404 rather than
// 403 so nobody can probe which dataset IDs exist.
export const requireDatasetOwner = asyncHandler(async (req, _res, next) => {
  const datasetId =
    req.params.id ?? req.params.datasetId ?? req.body?.datasetId;

  if (!datasetId) {
    throw new ApiError(400, "datasetId is required");
  }
  if (!isUuid(datasetId)) {
    throw new ApiError(404, "Dataset not found");
  }

  const result = await pool.query(
    `SELECT id, table_name FROM datasets WHERE id = $1 AND user_id = $2`,
    [datasetId, req.user.user_id],
  );

  if (result.rowCount === 0) {
    throw new ApiError(404, "Dataset not found");
  }

  req.dataset = result.rows[0];
  next();
});
