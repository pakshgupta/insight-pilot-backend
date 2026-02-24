import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import uploadOnCloudinary from "../utils/cloudinary.js";

// controllers/DatasetController.js
import Papa from "papaparse";

import fs from "fs/promises";
import { pool } from "../config/dbConfig.js";
import InsightsAnalyser from "../services/InsightsAnalyser.js";
import SchemaAnalyzer from "../services/SchemaAnalyser.js";

class DatasetController {
  /**
   * Main upload handler
   * POST /api/datasets/upload
   */
  async uploadCSV(req, res) {
    const client = await pool.connect();

    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const userId = req.user.user_id;

      if (!userId) {
        throw new ApiError(401, "Unauthorized");
      }
      const file = req.file;

      // Step 1: Parse CSV
      console.log("Step 1: Parsing CSV...");
      const csvContent = await fs.readFile(file.path, "utf-8");
      const parseResult = await this.parseCSV(csvContent);

      if (!parseResult.data || parseResult.data.length === 0) {
        throw new Error("CSV file is empty or invalid");
      }

      // Step 2: Analyze Schema
      console.log("Step 2: Analyzing schema...");
      const analyzer = new SchemaAnalyzer();
      const tableName = this.generateTableName(file.originalname);
      const schemaMetadata = analyzer.analyzeSchema(
        parseResult.data,
        tableName,
      );

      // Step 3: Store in Database (within transaction)
      console.log("Step 3: Storing dataset metadata...");
      await client.query("BEGIN");

      const datasetId = await this.storeDatasetMetadata(
        client,
        userId,
        file,
        schemaMetadata,
      );

      // Step 4: Create Dynamic Table and Insert Data
      console.log("Step 4: Creating table and inserting data...");
      await this.createDataTable(client, schemaMetadata);
      await this.insertDataInBatches(client, schemaMetadata, parseResult.data);

      // Step 5: Generate Default Insights (async, don't wait)
      console.log("Step 5: Triggering insight generation...");
      this.generateDefaultInsights(datasetId, schemaMetadata).catch((err) => {
        console.error("Insight generation failed:", err);
      });

      await client.query("COMMIT");

      // Cleanup uploaded file
      await fs.unlink(file.path).catch(() => {});
      try {
        const inferredTypes = {};
        for (const [colName, meta] of Object.entries(schemaMetadata.columns)) {
          inferredTypes[colName] = meta.type.toLowerCase();
        }

        const nullCounts = {};

        for (const [colName, meta] of Object.entries(schemaMetadata.columns)) {
          nullCounts[colName] = meta.nullCount ?? 0;
        }
      } catch (error) {
        console.error("something went wrong", error);
      }

      const dataQualityWarnings = Object.entries(schemaMetadata.columns)
        .filter(([, meta]) => meta.typeValidation?.hasDataQualityIssue)
        .map(([name, meta]) => ({
          column: name,
          warning: meta.typeValidation.warning,
        }));

      const multiValuedColumns = Object.entries(schemaMetadata.columns)
        .filter(([, meta]) => meta.type === "MULTI_VALUE")
        .map(([name, meta]) => ({
          column: name,
          delimiter: meta.delimiter,
        }));

      // Return response
      res.status(201).json({
        success: true,
        datasetId,
        metadata: {
          name: schemaMetadata.tableName,
          rowCount: schemaMetadata.rowCount,
          columnCount: Object.keys(schemaMetadata.columns).length,
          datasetType: schemaMetadata.businessContext.datasetType,
          primaryMetric: schemaMetadata.businessContext.primaryMetric,
          timeColumn: schemaMetadata.businessContext.timeColumn,
          foreignKeys: schemaMetadata.foreignKeys ?? [],
          dataQualityWarnings,
          multiValuedColumns,
        },
        message: "Dataset uploaded successfully. Insights are being generated.",
      });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Upload error:", error);

      res.status(500).json({
        success: false,
        error: error.message || "Failed to upload dataset",
      });
    } finally {
      client.release();
    }
  }

  /**
   * Parse CSV using PapaParse
   */
  parseCSV(csvContent) {
    return new Promise((resolve, reject) => {
      Papa.parse(csvContent, {
        header: true,
        dynamicTyping: true,
        skipEmptyLines: true,
        transformHeader: (header) => header.trim(),
        complete: (results) => {
          if (results.errors.length > 0) {
            console.warn("CSV parsing warnings:", results.errors);
          }
          resolve(results);
        },
        error: (error) => reject(error),
      });
    });
  }

  /**
   * Store dataset and column metadata in PostgreSQL
   */
  async storeDatasetMetadata(client, user_id, file, schemaMetadata) {
    const { businessContext, rowCount, tableName } = schemaMetadata;

    const datasetResult = await client.query(
      `INSERT INTO datasets 
       (user_id, name, table_name, dataset_type, row_count, primary_metric, time_column, 
        source_type, original_filename, file_size_bytes, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id`,
      [
        user_id,
        file.originalname.replace(".csv", ""),
        tableName,
        businessContext.datasetType,
        rowCount,
        businessContext.primaryMetric,
        businessContext.timeColumn,
        "csv_upload",
        file.originalname,
        file.size,
        "processing",
      ],
    );

    const datasetId = datasetResult.rows[0].id;

    const columnEntries = Object.entries(schemaMetadata.columns);
    for (let i = 0; i < columnEntries.length; i++) {
      const [originalName, columnMeta] = columnEntries[i];
      const statistics = this.extractStatistics(columnMeta);

      await client.query(
        `INSERT INTO dataset_columns 
         (dataset_id, original_name, sql_name, position, data_type, sql_type, 
          semantic_role, nullable, null_count, null_percentage, distinct_count,
          statistics, aggregation_hints, sample_values)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          datasetId,
          originalName,
          columnMeta.sqlName,
          i + 1,
          columnMeta.type,
          columnMeta.sqlType,
          columnMeta.semanticRole,
          columnMeta.nullable,
          columnMeta.nullCount,
          columnMeta.nullPercentage,
          columnMeta.type === "MULTI_VALUE"
            ? (columnMeta.uniqueTokenCount ?? null)
            : columnMeta.distinctCount,
          JSON.stringify(statistics),
          JSON.stringify(columnMeta.aggregations?.recommended || []),
          JSON.stringify(columnMeta.sampleValues || []),
        ],
      );
    }

    const foreignKeys = schemaMetadata.foreignKeys ?? [];
    for (const fk of foreignKeys) {
      await client.query(
        `INSERT INTO dataset_foreign_keys
         (dataset_id, column_name, referenced_table, referenced_column, confidence, basis)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING`,
        [
          datasetId,
          fk.column,
          fk.likelyReferences.table,
          fk.likelyReferences.column,
          fk.confidence,
          fk.basis,
        ],
      );
    }

    return datasetId;
  }

  /**
   * Extract relevant statistics from column metadata
   */
  extractStatistics(columnMeta) {
    const stats = {};

    if (columnMeta.type === "NUMBER") {
      stats.min = columnMeta.min;
      stats.max = columnMeta.max;
      stats.mean = columnMeta.mean;
      stats.median = columnMeta.median;
      stats.sum = columnMeta.sum;
      stats.stdDev = columnMeta.stdDev;
      stats.isMonetary = columnMeta.isMonetary;
      stats.scale = columnMeta.scale;
      stats.hasOutliers = columnMeta.hasOutliers;
    } else if (columnMeta.type === "DATE") {
      stats.min = columnMeta.min;
      stats.max = columnMeta.max;
      stats.format = columnMeta.format;
      stats.granularity = columnMeta.granularity;
      stats.rangeInDays = columnMeta.rangeInDays;
    } else if (columnMeta.type === "CATEGORY") {
      stats.uniqueCount = columnMeta.uniqueCount;
      stats.cardinality = columnMeta.cardinality;
      stats.topValues = columnMeta.topValues;
      stats.isBoolean = columnMeta.isBoolean;
    } else if (columnMeta.type === "MULTI_VALUE") {
      stats.delimiter = columnMeta.delimiter;
      stats.uniqueTokenCount = columnMeta.uniqueTokenCount;
      stats.topTokens = columnMeta.topTokens;
      stats.sqlHints = columnMeta.sqlHints;
    }

    if (columnMeta.typeValidation) {
      stats.typeValidation = {
        conformanceRate: columnMeta.typeValidation.conformanceRate,
        invalidCount: columnMeta.typeValidation.invalidCount,
        invalidSamples: columnMeta.typeValidation.invalidSamples,
        hasDataQualityIssue: columnMeta.typeValidation.hasDataQualityIssue,
        warning: columnMeta.typeValidation.warning,
      };
    }

    return stats;
  }

  /**
   * Create the actual data table in PostgreSQL
   */
  async createDataTable(client, schemaMetadata) {
    const { tableName, sqlSchema } = schemaMetadata;

    await client.query(`DROP TABLE IF EXISTS ${tableName}`);

    console.log(`Creating table ${schemaMetadata.sqlSchema.createTableSQL}`);
    await client.query(schemaMetadata.sqlSchema.createTableSQL);

    for (const indexSQL of schemaMetadata.sqlSchema.indexes) {
      await client.query(indexSQL);
    }
  }

  /**
   * Insert CSV data into the dynamic table in batches
   */
  async insertDataInBatches(client, schemaMetadata, data) {
    const { tableName, columns } = schemaMetadata;
    const columnNames = Object.values(columns).map((c) => c.sqlName);
    const batchSize = 1000;

    for (let i = 0; i < data.length; i += batchSize) {
      const batch = data.slice(i, i + batchSize);

      const values = [];
      const placeholders = [];
      let paramCounter = 1;

      batch.forEach((row) => {
        const rowPlaceholders = [];

        Object.keys(columns).forEach((originalName) => {
          const value = row[originalName];
          values.push(this.sanitizeValue(value, columns[originalName].type));
          rowPlaceholders.push(`$${paramCounter++}`);
        });

        placeholders.push(`(${rowPlaceholders.join(", ")})`);
      });

      const insertSQL = `
        INSERT INTO ${tableName} (${columnNames.join(", ")})
        VALUES ${placeholders.join(", ")}
      `;

      await client.query(insertSQL, values);
    }

    console.log(`Inserted ${data.length} rows into ${tableName}`);
  }

  /**
   * Sanitize values based on their detected type
   */
  sanitizeValue(value, type) {
    if (value === null || value === undefined || value === "") {
      return null;
    }

    switch (type) {
      case "NUMBER":
        return parseFloat(value);
      case "DATE":
        return new Date(value);
      case "MULTI_VALUE":
        return String(value);
      case "CATEGORY":
      case "TEXT":
      default:
        return String(value);
    }
  }

  /**
   * Generate default insights (async process)
   * ── UPDATED: wires in anomaly detection, forecasting, and significance prioritization ──
   */
  async generateDefaultInsights(datasetId, schemaMetadata) {
    const client = await pool.connect();

    try {
      const { tableName, businessContext, columns, rowCount } = schemaMetadata;
      const insights = [];

      const {
        timeColumn,
        primaryMetric,
        dimensions = [],
        supportedAnalyses = [],
      } = businessContext;

      const timeColMeta = timeColumn ? columns[timeColumn] : null;
      const metricColMeta = primaryMetric ? columns[primaryMetric] : null;

      const analyzer = new InsightsAnalyser();
      console.log("🔍 Generating insights for:", {
        tableName,
        timeColumn,
        primaryMetric,
        dimensions,
        timeColSQL: timeColMeta?.sqlName,
        metricColSQL: metricColMeta?.sqlName,
        dimensionsSQl: dimensions.map((d) => columns[d]?.sqlName),
      });

      // 1. OVERVIEW CARD - Always show dataset summary
      insights.push(
        await analyzer.generateOverviewCard(
          client,
          datasetId,
          tableName,
          rowCount,
          columns,
          businessContext,
        ),
      );

      // 2. PRIMARY METRIC KPI - If numeric column exists
      if (metricColMeta) {
        const insight = await analyzer.safeGenerateInsight(
          () =>
            analyzer.generateMetricKPI(
              client,
              datasetId,
              tableName,
              metricColMeta,
              primaryMetric,
            ),
          "Metric KPI",
        );
        if (insight) insights.push(insight);
      }

      // 3. TIME SERIES ANALYSIS - If date + metric exists
      if (timeColMeta && metricColMeta) {
        const trend = await analyzer.safeGenerateInsight(
          () =>
            analyzer.generateTimeTrend(
              client,
              datasetId,
              tableName,
              timeColMeta,
              metricColMeta,
              primaryMetric,
            ),
          "Time Trend",
        );
        if (trend) insights.push(trend);

        const movingAvg = await analyzer.safeGenerateInsight(
          () =>
            analyzer.generateMovingAverage(
              client,
              datasetId,
              tableName,
              timeColMeta,
              metricColMeta,
              primaryMetric,
            ),
          "Moving Average",
        );
        if (movingAvg) insights.push(movingAvg);

        const growth = await analyzer.safeGenerateInsight(
          () =>
            analyzer.generateGrowthRate(
              client,
              datasetId,
              tableName,
              timeColMeta,
              metricColMeta,
              primaryMetric,
            ),
          "Growth Rate",
        );
        if (growth) insights.push(growth);

        // ── NEW: Anomaly Detection ────────────────────────────────────────
        const anomaly = await analyzer.safeGenerateInsight(
          () =>
            analyzer.generateAnomalyDetection(
              client,
              datasetId,
              tableName,
              timeColMeta,
              metricColMeta,
              primaryMetric,
            ),
          "Anomaly Detection",
        );
        if (anomaly) insights.push(anomaly);

        // ── NEW: Forecast ─────────────────────────────────────────────────
        const forecast = await analyzer.safeGenerateInsight(
          () =>
            analyzer.generateForecast(
              client,
              datasetId,
              tableName,
              timeColMeta,
              metricColMeta,
              primaryMetric,
            ),
          "Forecast",
        );
        if (forecast) insights.push(forecast);
      }

      // 4. DISTRIBUTION ANALYSIS
      if (metricColMeta) {
        const dist = await analyzer.safeGenerateInsight(
          () =>
            analyzer.generateDistribution(
              client,
              datasetId,
              tableName,
              metricColMeta,
              primaryMetric,
            ),
          "Distribution",
        );
        if (dist) insights.push(dist);
      }

      // 5. CATEGORICAL BREAKDOWNS
      if (dimensions.length > 0 && metricColMeta) {
        const dim0Meta = columns[dimensions[0]];
        if (dim0Meta) {
          const topN = await analyzer.safeGenerateInsight(
            () =>
              analyzer.generateTopN(
                client,
                datasetId,
                tableName,
                dimensions[0],
                dim0Meta,
                metricColMeta,
                primaryMetric,
              ),
            "Top N",
          );
          if (topN) insights.push(topN);

          if (dim0Meta.uniqueCount <= 10) {
            const composition = await analyzer.safeGenerateInsight(
              () =>
                analyzer.generateComposition(
                  client,
                  datasetId,
                  tableName,
                  dimensions[0],
                  dim0Meta,
                  metricColMeta,
                  primaryMetric,
                ),
              "Composition",
            );
            if (composition) insights.push(composition);
          }
        }

        if (dimensions.length > 1) {
          const dim1Meta = columns[dimensions[1]];
          if (dim0Meta && dim1Meta) {
            const multiDim = await analyzer.safeGenerateInsight(
              () =>
                analyzer.generateMultiDimensional(
                  client,
                  datasetId,
                  tableName,
                  dimensions[0],
                  dim0Meta,
                  dimensions[1],
                  dim1Meta,
                  metricColMeta,
                  primaryMetric,
                ),
              "Multi-dimensional",
            );
            if (multiDim) insights.push(multiDim);
          }
        }
      }

      // 6. TIME-BASED CATEGORICAL ANALYSIS
      if (timeColMeta && dimensions.length > 0 && metricColMeta) {
        const dim0Meta = columns[dimensions[0]];
        if (dim0Meta) {
          const catTrend = await analyzer.safeGenerateInsight(
            () =>
              analyzer.generateCategoryTrend(
                client,
                datasetId,
                tableName,
                timeColMeta,
                dimensions[0],
                dim0Meta,
                metricColMeta,
                primaryMetric,
              ),
            "Category Trend",
          );
          if (catTrend) insights.push(catTrend);
        }
      }

      // 7. CORRELATION / SCATTER (if multiple numeric columns)
      const numericCols = Object.entries(columns)
        .filter(
          ([, meta]) => meta.type === "NUMBER" && meta.type !== "MULTI_VALUE",
        )
        .map(([name]) => name);

      if (numericCols.length >= 2) {
        const correlation = await analyzer.safeGenerateInsight(
          () =>
            analyzer.generateCorrelation(
              client,
              datasetId,
              tableName,
              numericCols[0],
              columns[numericCols[0]],
              numericCols[1],
              columns[numericCols[1]],
            ),
          "Correlation",
        );
        if (correlation) insights.push(correlation);
      }

      // 8. DATA QUALITY INSIGHTS
      const quality = await analyzer.safeGenerateInsight(
        () =>
          analyzer.generateDataQuality(client, datasetId, tableName, columns),
        "Data Quality",
      );
      if (quality) insights.push(quality);

      // 9. STATISTICAL SUMMARY (if numeric columns exist)
      if (numericCols.length > 0) {
        const stats = await analyzer.safeGenerateInsight(
          () =>
            analyzer.generateStatsSummary(
              client,
              datasetId,
              tableName,
              numericCols,
              columns,
            ),
          "Statistical Summary",
        );
        if (stats) insights.push(stats);
      }

      // ── NEW: Re-rank all insights by statistical significance before storing ──
      // Filter nulls first — prioritizeBySignificance expects a clean array
      const validInsights = insights.filter(Boolean);
      const prioritizedInsights =
        analyzer.prioritizeBySignificance(validInsights);

      console.log(
        `📊 Prioritized ${prioritizedInsights.length} insights by significance`,
      );

      // Store insights in database (already filtered and ranked)
      for (const insight of prioritizedInsights) {
        try {
          await client.query(
            `INSERT INTO insights 
             (dataset_id, insight_type, title, description, sql_query, result_data, chart_type, priority, metadata)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              insight.datasetId,
              insight.insightType,
              insight.title,
              insight.description,
              insight.sqlQuery,
              JSON.stringify(insight.resultData),
              insight.chartType,
              insight.priority,
              JSON.stringify(insight.metadata || {}),
            ],
          );
        } catch (err) {
          console.error(
            `❌ Failed to store insight: ${insight.title}`,
            err.message,
          );
          // Continue with other insights even if one fails
        }
      }

      // Mark dataset as ready
      await client.query(`UPDATE datasets SET status = 'ready' WHERE id = $1`, [
        datasetId,
      ]);

      console.log(
        `✅ Generated ${prioritizedInsights.length} insights for dataset ${datasetId}`,
      );
      return prioritizedInsights;
    } catch (error) {
      console.error("❌ Insight generation error:", error);

      await client.query(
        `UPDATE datasets SET status = 'failed', error_message = $1 WHERE id = $2`,
        [error.message, datasetId],
      );
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Generate unique table name from filename
   */
  generateTableName(filename) {
    const baseName = filename
      .replace(/\.csv$/i, "")
      .replace(/[^a-zA-Z0-9]+/g, "_")
      .toLowerCase();

    const timestamp = Date.now();
    return `data_${baseName}_${timestamp}`;
  }

  /**
   * Get dataset metadata for LLM context
   * GET /api/datasets/:id/metadata
   */
  async getDatasetMetadata(req, res) {
    try {
      const { id } = req.params;

      const result = await pool.query(
        "SELECT * FROM dataset_metadata_view WHERE id = $1",
        [id],
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Dataset not found" });
      }

      res.json({
        success: true,
        metadata: result.rows[0],
      });
    } catch (error) {
      console.error("Get metadata error:", error);
      res.status(500).json({ error: "Failed to retrieve metadata" });
    }
  }

  /**
   * Get default insights for a dataset
   * GET /api/datasets/:id/insights
   */
  async getInsights(req, res) {
    try {
      const { id: datasetId } = req.params;

      if (!datasetId) {
        return res.status(400).json({
          success: false,
          error: "datasetId is required",
        });
      }

      const datasetCheck = await pool.query(
        `SELECT id FROM datasets WHERE id = $1`,
        [datasetId],
      );

      if (datasetCheck.rowCount === 0) {
        return res.status(404).json({
          success: false,
          error: "Dataset not found",
        });
      }

      const result = await pool.query(
        `SELECT * FROM insights 
         WHERE dataset_id = $1 AND is_visible = true
         ORDER BY priority DESC, created_at DESC`,
        [datasetId],
      );

      res.json({
        success: true,
        insights: result.rows,
      });
    } catch (error) {
      console.error("Get insights error:", error);
      res.status(500).json({ error: "Failed to retrieve insights" });
    }
  }

  /**
   * Get all CSV files for the authenticated user
   * GET /api/files/
   */
  async getCsvFiles(req, res) {
    const userId = req.user.user_id;
    if (!userId) {
      throw new ApiError(404, "User not found");
    }
    const result = await pool.query(
      `SELECT 
      id,
      user_id,
      name,
      original_filename,
      row_count,
      file_size_bytes,
      created_at
   FROM datasets
   WHERE source_type = 'csv_upload'
     AND user_id = $1
   ORDER BY created_at DESC`,
      [userId],
    );

    if (!result.rows || result.rows.length === 0) {
      throw new ApiError(500, "Something went wrong");
    }
    const files = result.rows;
    return res
      .status(201)
      .json(new ApiResponse(201, files, "All files fetched successfully"));
  }

  async csvPreview(req, res) {
    const datasetId = req.params.id;

    if (!datasetId) {
      throw new ApiError(400, "datasetId is required");
    }

    const client = await pool.connect();

    if (!client) {
      throw new ApiError(500, "Connection error");
    }

    try {
      const metaResult = await client.query(
        `SELECT table_name FROM datasets WHERE id = $1`,
        [datasetId],
      );

      if (metaResult.rowCount === 0) {
        throw new ApiError(404, "Dataset not found");
      }

      const tableName = metaResult.rows[0].table_name;

      const dataResult = await client.query(
        `SELECT * FROM ${tableName} LIMIT 20`,
      );

      const rows = dataResult.rows;

      if (!rows || rows.length === 0) {
        return res
          .status(200)
          .json(
            new ApiResponse(200, { columns: [], rows: [] }, "No data found"),
          );
      }

      const data = {
        columns: Object.keys(rows[0]),
        rows,
      };

      return res
        .status(200)
        .json(new ApiResponse(200, data, "Data fetched successfully"));
    } finally {
      client.release();
    }
  }

  // ── NEW ──────────────────────────────────────────────────────────────────
  /**
   * On-demand drill-down — called when a user clicks a chart data point.
   * Does NOT persist to DB; returns the result immediately for rendering.
   * POST /api/datasets/:id/drilldown
   *
   * Body:
   * {
   *   filterColumn:    "region",           // sql column that was clicked
   *   filterValue:     "Europe",           // the value the user selected
   *   breakdownColumn: "product_category", // secondary dimension to break by
   *   metricColumn:    "revenue",          // sql column to aggregate
   *   metricName:      "Revenue",          // display name (optional)
   *   dateColumn:      "order_date",       // optional — triggers time-series drill
   *   dateGranularity: "month"             // optional — "day" | "week" | "month"
   * }
   */
  async getDrillDown(req, res) {
    const { id: datasetId } = req.params;

    if (!datasetId) {
      return res.status(400).json({
        success: false,
        error: "datasetId is required",
      });
    }

    const {
      filterColumn,
      filterValue,
      breakdownColumn,
      metricColumn,
      metricName,
      dateColumn = null,
      dateGranularity = "day",
    } = req.body;

    // Validate required fields
    if (!filterColumn || filterValue === undefined || !metricColumn) {
      return res.status(400).json({
        success: false,
        error: "filterColumn, filterValue, and metricColumn are required",
      });
    }

    if (!dateColumn && !breakdownColumn) {
      return res.status(400).json({
        success: false,
        error: "Either breakdownColumn or dateColumn must be provided",
      });
    }

    const client = await pool.connect();

    try {
      // Resolve the actual table name from the dataset record
      const metaResult = await client.query(
        `SELECT table_name FROM datasets WHERE id = $1`,
        [datasetId],
      );

      if (metaResult.rowCount === 0) {
        return res.status(404).json({
          success: false,
          error: "Dataset not found",
        });
      }

      const tableName = metaResult.rows[0].table_name;
      const analyzer = new InsightsAnalyser();

      const insight = await analyzer.generateDrillDown(
        client,
        parseInt(datasetId, 10),
        tableName,
        {
          filterColumn,
          filterValue,
          breakdownColumn,
          metricColumn,
          metricName: metricName || metricColumn,
          dateColumn,
          dateGranularity,
        },
      );

      return res.status(200).json({
        success: true,
        insight,
      });
    } catch (error) {
      console.error("Drill-down error:", error);
      return res.status(500).json({
        success: false,
        error: error.message || "Failed to generate drill-down",
      });
    } finally {
      client.release();
    }
  }
  testapi(_, res) {
    try {
      return res.status(200).json({
        success: true,
        message: "Test API endpoint working",
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        error: error.message || "Failed to test API endpoint",
      });
    }
  }
}

const datasetController = new DatasetController();
export default datasetController;

export const uploadFile = asyncHandler(async (req, res) => {
  const file = req.file;
  if (!file) {
    throw new ApiError(400, "No file uploaded");
  }
  const result = await uploadOnCloudinary(file.path);
  if (!result) {
    throw new ApiError(500, "Failed to upload file to Cloudinary");
  }
  // will store in user files
  console.log({
    public_id: result.public_id,
    resource_type: result.resource_type,
    folder: result.folder,
    secure_url: result.secure_url,
  });
  return res
    .status(200)
    .json(
      new ApiResponse(
        200,
        { url: result.secure_url },
        "File uploaded successfully",
      ),
    );
});
