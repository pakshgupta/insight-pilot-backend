import crypto from "crypto";
import { pool } from "../config/dbConfig.js";
class QueryCache {
  constructor(ttlMinutes = 60) {
    this.ttl = ttlMinutes;
  }

  async get(queryHash, datasetId) {
    const result = await pool.query(
      `SELECT result_data, chart_config, created_at, query_text AS query, sql_query, summary, execution_time, row_count, execution_flow as executionFlow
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

  async set(
    queryHash,
    datasetId,
    data,
    chartConfig,
    query,
    sql,
    summary,
    executionTime,
    rowCount,
    executionFlow,
  ) {
    await pool.query(
      `    INSERT INTO query_cache (
      query_hash,
      dataset_id,
      result_data,
      chart_config,
      query_text,
      sql_query,
      summary,
      execution_time,
      row_count,
      execution_flow
    )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (query_hash, dataset_id) 
       DO UPDATE SET result_data = $3, chart_config = $4, query_text = $5, sql_query = $6, summary = $7, execution_time = $8, row_count = $9, execution_flow = $10`,
      [
        queryHash,
        datasetId,
        JSON.stringify(data),
        JSON.stringify(chartConfig),
        query,
        sql,
        summary || null,
        executionTime || null,
        rowCount || null,
        JSON.stringify(executionFlow) || null,
      ],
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
