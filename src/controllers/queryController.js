import { pool } from "../config/dbConfig.js";
import DatasetService from "../services/DatasetService.js";
import QueryCache from "../services/QueryCache.js";
import QueryProcessingGraph from "../services/QueryProcessingGraph.js";
import SimpleQueryMatcher from "../services/SimpleQueryMatcher.js";
import { ApiError } from "../utils/ApiError.js";

class QueryController {
  constructor() {
    this.queryGraph = new QueryProcessingGraph();
    this.cache = new QueryCache(60); // 60 minutes TTL
    this.simpleMatcher = new SimpleQueryMatcher();
    this.dataset = new DatasetService();
  }

  /**
   * Handle natural language query
   * POST /api/queries/ask
   *
   * Body: {
   *   query: "Show revenue trend for last 7 days",
   *   datasetId: "uuid-here"
   * }
   */
  async askQuery(req, res) {
    try {
      const { query, datasetId } = req.body;
      // const userId = req.user.id; // From auth middleware
      const userId = "ef3f0898-ba03-4dbe-aa37-feff6599c352";
      if (!userId) {
        throw new ApiError(404, "User not found");
      }
      // Validate input
      if (!query || !datasetId) {
        return res.status(400).json({
          success: false,
          error: "Both query and datasetId are required",
        });
      }

      // Process query through LangGraph
      console.log(`Processing query: "${query}" for dataset ${datasetId}`);

      const metadata = await this.dataset.getDatasetMetadataById(datasetId);

      // 2️⃣ Check cache
      const queryHash = this.cache.hashQuery(query);
      const cached = await this.cache.get(queryHash, datasetId);
      if (cached) {
        return res.json({
          success: true,
          cached: true,
          data: cached.result_data,
          chart: cached.chart_config,
          query: cached.query,
          sql: cached.sql_query,
          summary: cached.summary,
          executionTime: cached.execution_time,
          rowCount: cached.row_count,
          executionFlow: cached.executionflow,
        });
      }

      // 3️⃣ Try simple pattern match (no LLM)
      const simpleResult = await this.simpleMatcher.match(query, metadata);
      if (simpleResult) {
        await this.cache.set(
          queryHash,
          datasetId,
          simpleResult.data,
          simpleResult.chart,
          simpleResult.query,
          // simpleResult.summery,
          // simpleResult.executionTime,
          // simpleResult.rowCount,
        );
        return res.json(simpleResult);
      }

      const result = await this.queryGraph.processQuery(
        query,
        datasetId,
        userId,
      );
      console.log("Query processing result:", result);

      // Cache the result
      if (result.success) {
        await this.cache.set(
          queryHash,
          datasetId,
          result.data,
          result.chart,
          result.query,
          result.sql,
          result.summary,
          result.executionTime,
          result.rowCount,
          result.executionFlow,
        );
      }

      // Return response
      res.json(result);
    } catch (error) {
      console.error("Query processing error:", error);

      res.status(500).json({
        success: false,
        error: "Failed to process query",
        details: error.message,
      });
    }
  }

  /**
   * Get query history for a dataset
   * GET /api/queries/history/:datasetId
   */
  async getQueryHistory(req, res) {
    try {
      const { datasetId } = req.params;
      const { limit = 20 } = req.query;

      const result = await pool.query(
        `SELECT 
           id,
           natural_language_query,
           generated_sql,
           execution_status,
           execution_time_ms,
           rows_returned,
           chart_type,
           created_at
         FROM query_history
         WHERE dataset_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [datasetId, limit],
      );

      res.json({
        success: true,
        history: result.rows,
      });
    } catch (error) {
      console.error("Get history error:", error);

      res.status(500).json({
        success: false,
        error: "Failed to retrieve query history",
      });
    }
  }

  /**
   * Re-run a previous query
   * POST /api/queries/rerun/:queryId
   */
  async rerunQuery(req, res) {
    try {
      const { queryId } = req.params;
      const userId = req.user.id;

      // Get original query
      const queryResult = await pool.query(
        `SELECT natural_language_query, dataset_id 
         FROM query_history 
         WHERE id = $1`,
        [queryId],
      );

      if (queryResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: "Query not found",
        });
      }

      const { natural_language_query, dataset_id } = queryResult.rows[0];

      // Re-process query
      const result = await this.queryGraph.processQuery(
        natural_language_query,
        dataset_id,
        userId,
      );

      res.json(result);
    } catch (error) {
      console.error("Rerun query error:", error);

      res.status(500).json({
        success: false,
        error: "Failed to rerun query",
      });
    }
  }

  /**
   * Get suggested queries based on dataset
   * GET /api/queries/suggestions/:datasetId
   */
  async getSuggestions(req, res) {
    try {
      const { datasetId } = req.params;

      // Get dataset metadata
      const metadataResult = await pool.query(
        `SELECT * FROM dataset_metadata_view WHERE id = $1`,
        [datasetId],
      );

      if (metadataResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: "Dataset not found",
        });
      }

      const metadata = metadataResult.rows[0];
      const suggestions = this.generateSuggestions(metadata);

      res.json({
        success: true,
        suggestions,
      });
    } catch (error) {
      console.error("Get suggestions error:", error);

      res.status(500).json({
        success: false,
        error: "Failed to generate suggestions",
      });
    }
  }

  /**
   * Generate smart query suggestions based on dataset
   */
  generateSuggestions(metadata) {
    const suggestions = [];
    const primaryMetric = metadata.primary_metric;
    const timeColumn = metadata.time_column;

    const columns = JSON.parse(metadata.columns || "[]");
    const dimensions = columns
      .filter(
        (c) => c.dataType === "CATEGORY" && c.statistics?.uniqueCount < 100,
      )
      .map((c) => c.originalName);

    // Time-based suggestions
    if (timeColumn && primaryMetric) {
      suggestions.push({
        category: "Trends",
        queries: [
          `Show ${primaryMetric} trend for last 7 days`,
          `Compare ${primaryMetric} this month vs last month`,
          `Show daily ${primaryMetric} for this year`,
        ],
      });
    }

    // Dimension-based suggestions
    if (dimensions.length > 0 && primaryMetric) {
      const topDimension = dimensions[0];
      suggestions.push({
        category: "Breakdowns",
        queries: [
          `Top 10 ${topDimension} by ${primaryMetric}`,
          `${primaryMetric} breakdown by ${topDimension}`,
          `Which ${topDimension} has highest ${primaryMetric}?`,
        ],
      });
    }

    // Aggregation suggestions
    if (primaryMetric) {
      suggestions.push({
        category: "Summary",
        queries: [
          `What is the total ${primaryMetric}?`,
          `What is the average ${primaryMetric}?`,
          `Show ${primaryMetric} summary statistics`,
        ],
      });
    }

    return suggestions;
  }

  /**
   * Provide feedback on a query result
   * POST /api/queries/feedback/:queryId
   *
   * Body: {
   *   rating: 4,
   *   feedback: "Great result but could be faster"
   * }
   */
  async submitFeedback(req, res) {
    try {
      const { queryId } = req.params;
      const { rating, feedback } = req.body;

      await pool.query(
        `UPDATE query_history 
         SET user_rating = $1, user_feedback = $2
         WHERE id = $3`,
        [rating, feedback, queryId],
      );

      res.json({
        success: true,
        message: "Feedback submitted",
      });
    } catch (error) {
      console.error("Submit feedback error:", error);

      res.status(500).json({
        success: false,
        error: "Failed to submit feedback",
      });
    }
  }
}

const queryController = new QueryController();
export default queryController;
