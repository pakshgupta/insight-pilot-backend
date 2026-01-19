import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import uploadOnCloudinary from "../utils/cloudinary.js";

// controllers/DatasetController.js
import Papa from "papaparse";

import fs from "fs/promises";
import { pool } from "../config/dbConfig.js";
import { Dataset } from "../models/dataset.js";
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

      // const userId = req.user.id; // From auth middleware
      const userId = "550e8400-e29b-41d4-a716-446655440000";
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

        // await Dataset.create({
        //   userId,
        //   name: schemaMetadata.tableName,
        //   datasetId,
        //   tableSchema: {
        //     columns: Object.keys(schemaMetadata.columns),
        //     columnCount: Object.keys(schemaMetadata.columns).length,
        //     inferredTypes,
        //   },
        //   stats: {
        //     rowCount: schemaMetadata.rowCount,
        //     nullCounts,
        //   },
        //   datasetType: schemaMetadata.businessContext.datasetType,
        //   primaryMetric: schemaMetadata.businessContext.primaryMetric,
        //   timeColumn: schemaMetadata.businessContext.timeColumn,
        //   status: "ready",
        // });
      } catch (error) {
        console.error("something went wrong", error);
      }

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
    // async storeDatasetMetadata(client, file, schemaMetadata) {
    const { businessContext, rowCount, tableName } = schemaMetadata;

    // Insert dataset record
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

    // Insert column metadata
    const columnEntries = Object.entries(schemaMetadata.columns);
    for (let i = 0; i < columnEntries.length; i++) {
      const [originalName, columnMeta] = columnEntries[i];

      // Extract statistics based on column type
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
          columnMeta.distinctCount,
          JSON.stringify(statistics),
          JSON.stringify(columnMeta.aggregations?.recommended || []),
          JSON.stringify(columnMeta.sampleValues || []),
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
    }

    return stats;
  }

  /**
   * Create the actual data table in PostgreSQL
   */
  async createDataTable(client, schemaMetadata) {
    const { tableName, sqlSchema } = schemaMetadata;

    // Drop table if exists (for re-uploads)
    await client.query(`DROP TABLE IF EXISTS ${tableName}`);

    console.log(`Creating table ${schemaMetadata.sqlSchema.createTableSQL}`);
    // Create table
    await client.query(schemaMetadata.sqlSchema.createTableSQL);

    // Create recommended indexes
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

      batch.forEach((row, rowIndex) => {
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
      case "CATEGORY":
      case "TEXT":
      default:
        return String(value);
    }
  }

  /**
   * Generate default insights (async process)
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

      // Get column metadata for SQL names - these are ORIGINAL column names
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
        // Daily/Weekly/Monthly trend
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

        // Moving average (smoothed trend)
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

        // Growth rate analysis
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
      }

      // 4. DISTRIBUTION ANALYSIS
      if (metricColMeta) {
        // Histogram - value distribution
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
        // Top N (Bar chart)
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

          // Pie chart for composition (if low cardinality)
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

        // Multi-dimensional: Top N by 2 dimensions (stacked bar)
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
        .filter(([, meta]) => meta.type === "NUMBER")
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

      // Store all insights in database
      for (const insight of insights) {
        if (!insight) continue; // Skip null insights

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
        `✅ Generated ${insights.length} insights for dataset ${datasetId}`,
      );
      return insights;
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
   * Get default insights for a dataset
   * GET /api/files/
   */
  async getCsvFiles(req, res) {
    const result = await Dataset.find();
    if (!result) {
      throw new ApiError(500, "Something went wrong");
    }
    return res
      .status(201)
      .json(new ApiResponse(201, result, "All files fetched successfully"));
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
