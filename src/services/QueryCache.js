import crypto from "crypto";
import { pool } from "../config/dbConfig.js";
class QueryCache {
  constructor(ttlMinutes = 60) {
    this.ttl = ttlMinutes;
  }

  async get(queryHash, datasetId) {
    const result = await pool.query(
      `SELECT result_data, chart_config, created_at
       FROM query_cache
       WHERE query_hash = $1 
         AND dataset_id = $2
         AND created_at > NOW() - INTERVAL '${this.ttl} minutes'
       ORDER BY created_at DESC
       LIMIT 1`,
      [queryHash, datasetId],
    );
    return result.rows[0] || null;
  }

  async set(queryHash, datasetId, data, chartConfig) {
    await pool.query(
      `INSERT INTO query_cache 
       (query_hash, dataset_id, result_data, chart_config)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (query_hash, dataset_id) 
       DO UPDATE SET result_data = $3, chart_config = $4, created_at = NOW()`,
      [queryHash, datasetId, JSON.stringify(data), JSON.stringify(chartConfig)],
    );
  }

  hashQuery(query) {
    return crypto
      .createHash("md5")
      .update(query.toLowerCase().trim())
      .digest("hex");
  }
}

export default QueryCache;
