// ═══════════════════════════════════════════════════════════════════════════
// SCHEMA ANALYZER FOR TEXT-TO-SQL SYSTEM
// Purpose: Generate rich metadata that helps LLM write accurate SQL queries
// ═══════════════════════════════════════════════════════════════════════════

import _ from "lodash";

class SchemaAnalyzer {
  constructor() {
    this.datePatterns = [
      /^\d{4}-\d{2}-\d{2}$/,
      /^\d{2}\/\d{2}\/\d{4}$/,
      /^\d{4}\/\d{2}\/\d{2}$/,
    ];

    // Business domain keywords for semantic understanding
    this.semanticHints = {
      revenue: [
        "revenue",
        "sales",
        "amount",
        "total",
        "price",
        "value",
        "cost",
        "income",
      ],
      customer: ["customer", "client", "user", "buyer", "account"],
      product: ["product", "item", "sku", "category", "name"],
      time: [
        "date",
        "time",
        "created",
        "updated",
        "order",
        "transaction",
        "timestamp",
      ],
      location: ["region", "country", "state", "city", "location", "address"],
      status: ["status", "state", "type", "category", "stage"],
      quantity: ["quantity", "count", "units", "qty", "items"],
    };

    // ── NEW: delimiters to detect multi-valued cells ──────────────────────
    this.multiValueDelimiters = [",", ";", "|", " | "];
  }

  /**
   * Main entry: Analyzes CSV and returns LLM-ready schema metadata
   * @param {Array<Object>} parsedData - PapaParse output
   * @param {String} tableName - Name to use in PostgreSQL
   * @returns {Object} Complete dataset metadata
   */
  analyzeSchema(parsedData, tableName = "dataset") {
    if (!parsedData || parsedData.length === 0) {
      throw new Error("No data provided for schema analysis");
    }

    const rowCount = parsedData.length;
    const columns = this.analyzeColumns(parsedData);
    const businessContext = this.inferBusinessContext(columns, tableName);
    const sqlSchema = this.generatePostgreSQLSchema(columns, tableName);
    const queryTemplates = this.generateQueryTemplates(
      columns,
      businessContext,
    );

    // ── NEW: foreign key inference runs after all columns are analyzed ────
    const foreignKeys = this.detectForeignKeys(columns, tableName);

    return {
      // Basic metadata
      tableName,
      rowCount,
      analyzedAt: new Date().toISOString(),

      // Column-level metadata (detailed)
      columns,

      // Business intelligence layer
      businessContext,

      // SQL generation helpers
      sqlSchema,
      queryTemplates,

      // ── NEW ──────────────────────────────────────────────────────────────
      foreignKeys,

      // LLM instruction hints
      llmInstructions: this.generateLLMInstructions(
        columns,
        businessContext,
        tableName,
        foreignKeys, // pass through so the LLM prompt can reference them
      ),
    };
  }

  /**
   * Analyzes each column with SQL-generation focus
   */
  analyzeColumns(data) {
    const firstRow = data[0];
    const columnNames = Object.keys(firstRow);
    const analyzed = {};

    for (const colName of columnNames) {
      const values = data
        .map((row) => row[colName])
        .filter((v) => v !== null && v !== undefined && v !== "");
      const nonNullCount = values.length;

      if (nonNullCount === 0) {
        analyzed[colName] = {
          originalName: colName,
          sqlName: this.toSnakeCase(colName),
          type: "UNKNOWN",
          sqlType: "TEXT",
          nullable: true,
          nullCount: data.length,
          semanticRole: "unknown",
        };
        continue;
      }

      // ── NEW: multi-value check BEFORE type detection ──────────────────
      const multiValueMeta = this.detectMultiValuedColumn(values);
      if (multiValueMeta.isMultiValued) {
        const baseMetadata = {
          originalName: colName,
          sqlName: this.toSnakeCase(colName),
          type: "MULTI_VALUE",
          sqlType: "TEXT[]", // PostgreSQL array type
          semanticRole: this.detectSemanticRole(colName, "MULTI_VALUE"),
          nullable: data.length > nonNullCount,
          nullCount: data.length - nonNullCount,
          nullPercentage: parseFloat(
            (((data.length - nonNullCount) / data.length) * 100).toFixed(2),
          ),
          sampleValues: _.sampleSize(values, 3),
          ...multiValueMeta,
        };
        analyzed[colName] = baseMetadata;
        continue;
      }

      // ── IMPROVED: strict type detection with validation report ────────
      const { columnType, typeValidation } =
        this.detectColumnTypeStrict(values);
      const semanticRole = this.detectSemanticRole(colName, columnType);
      const sqlType = this.mapToSQLType(columnType, values);

      const baseMetadata = {
        originalName: colName,
        sqlName: this.toSnakeCase(colName),
        type: columnType,
        sqlType,
        semanticRole,
        nullable: data.length > nonNullCount,
        nullCount: data.length - nonNullCount,
        nullPercentage: parseFloat(
          (((data.length - nonNullCount) / data.length) * 100).toFixed(2),
        ),
        sampleValues: _.sampleSize(values, 3),
        // ── NEW: surface validation warnings so the LLM knows about dirty data
        typeValidation,
      };

      switch (columnType) {
        case "NUMBER":
          analyzed[colName] = {
            ...baseMetadata,
            ...this.analyzeNumericColumn(values, semanticRole),
          };
          break;
        case "DATE":
          analyzed[colName] = {
            ...baseMetadata,
            ...this.analyzeDateColumn(values),
          };
          break;
        case "CATEGORY":
          analyzed[colName] = {
            ...baseMetadata,
            ...this.analyzeCategoryColumn(values),
          };
          break;
        case "TEXT":
          analyzed[colName] = {
            ...baseMetadata,
            ...this.analyzeTextColumn(values),
          };
          break;
        default:
          analyzed[colName] = baseMetadata;
      }
    }

    return analyzed;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // NEW FEATURE 1 — MULTI-VALUED COLUMN DETECTION
  // Catches columns like "Red,Blue,Green" that would break GROUP BY / SUM
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Detects whether a column stores multiple values per cell.
   * Returns rich metadata so the LLM can generate unnest() / array queries.
   * @param {Array<string>} values
   * @returns {Object}
   */
  detectMultiValuedColumn(values) {
    const sample = values.slice(0, Math.min(50, values.length));

    for (const delimiter of this.multiValueDelimiters) {
      const multiValueRows = sample.filter(
        (v) =>
          String(v).includes(delimiter) &&
          String(v).split(delimiter).length > 1,
      );

      // If >40 % of sampled rows contain the delimiter, treat as multi-valued
      if (multiValueRows.length / sample.length > 0.4) {
        const allTokens = values.flatMap((v) =>
          String(v)
            .split(delimiter)
            .map((t) => t.trim())
            .filter(Boolean),
        );
        const uniqueTokens = [...new Set(allTokens)];

        return {
          isMultiValued: true,
          delimiter,
          uniqueTokenCount: uniqueTokens.size,
          topTokens: _.take(
            _.orderBy(_.toPairs(_.countBy(allTokens)), ([, c]) => c, "desc"),
            10,
          ).map(([value, count]) => ({ value, count })),

          // SQL guidance for LLM
          sqlHints: {
            note: `This column stores delimited arrays. Avoid direct GROUP BY — use unnest() to expand.`,
            expandExample: `SELECT unnest(string_to_array(${this.toSnakeCase(
              "", // placeholder; caller substitutes sqlName
            )}, '${delimiter}')) AS value FROM {table}`,
            arrayAgg: `ARRAY_AGG(column)`,
          },
        };
      }
    }

    return { isMultiValued: false };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // NEW FEATURE 2 — STRICT TYPE DETECTION WITH VALIDATION REPORT
  // Replaces the old isNumber / isDate heuristics that passed "123abc"
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Strict column type detection — tracks invalid / mixed-type cells
   * instead of silently ignoring them.
   * @param {Array} values  — non-null values for the column
   * @returns {{ columnType: string, typeValidation: Object }}
   */
  detectColumnTypeStrict(values) {
    const sample = values.slice(0, Math.min(100, values.length));
    const total = sample.length;

    // ── Date check ────────────────────────────────────────────────────────
    const dateResults = sample.map((v) => ({
      value: v,
      valid: this.isDateStrict(v),
    }));
    const validDates = dateResults.filter((r) => r.valid).length;

    if (validDates / total > 0.8) {
      const invalidDateSamples = dateResults
        .filter((r) => !r.valid)
        .slice(0, 3)
        .map((r) => r.value);

      return {
        columnType: "DATE",
        typeValidation: {
          dominantType: "DATE",
          conformanceRate: parseFloat(((validDates / total) * 100).toFixed(2)),
          invalidCount: total - validDates,
          invalidSamples: invalidDateSamples,
          hasDataQualityIssue: total - validDates > 0,
          warning:
            total - validDates > 0
              ? `${total - validDates} value(s) did not parse as a valid date.`
              : null,
        },
      };
    }

    // ── Number check (strict: must be purely numeric) ─────────────────────
    const numberResults = sample.map((v) => ({
      value: v,
      valid: this.isNumberStrict(v),
    }));
    const validNumbers = numberResults.filter((r) => r.valid).length;

    if (validNumbers / total > 0.8) {
      const invalidNumberSamples = numberResults
        .filter((r) => !r.valid)
        .slice(0, 3)
        .map((r) => r.value);

      return {
        columnType: "NUMBER",
        typeValidation: {
          dominantType: "NUMBER",
          conformanceRate: parseFloat(
            ((validNumbers / total) * 100).toFixed(2),
          ),
          invalidCount: total - validNumbers,
          invalidSamples: invalidNumberSamples,
          hasDataQualityIssue: total - validNumbers > 0,
          warning:
            total - validNumbers > 0
              ? `${total - validNumbers} value(s) look numeric but contain non-numeric characters (e.g. "${invalidNumberSamples[0]}"). Aggregations like SUM/AVG may fail without casting.`
              : null,
        },
      };
    }

    // ── Category vs Text ──────────────────────────────────────────────────
    const uniqueCount = new Set(values).size;
    const cardinalityRatio = uniqueCount / values.length;
    const columnType =
      cardinalityRatio < 0.05 || uniqueCount < 50 ? "CATEGORY" : "TEXT";

    return {
      columnType,
      typeValidation: {
        dominantType: columnType,
        conformanceRate: 100,
        invalidCount: 0,
        invalidSamples: [],
        hasDataQualityIssue: false,
        warning: null,
      },
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // NEW FEATURE 3 — FOREIGN KEY DETECTION
  // Cross-references columns named *_id / *_key and flags likely FK relationships
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Infers probable foreign key relationships from column naming conventions.
   * Works for single-table analysis by flagging FK candidates with the table
   * they likely reference; multi-table resolution can extend this later.
   *
   * @param {Object} columns   — analyzed column map
   * @param {String} tableName — current table name
   * @returns {Array<Object>}  — list of FK candidates
   */
  detectForeignKeys(columns, tableName) {
    const foreignKeys = [];

    for (const [colName, meta] of Object.entries(columns)) {
      const lower = colName.toLowerCase();

      // ── Pattern 1: ends with _id or _key ─────────────────────────────
      const idMatch = lower.match(/^(.+?)(?:_id|_key)$/);
      if (idMatch) {
        const referencedTable = idMatch[1]; // e.g. "customer" from "customer_id"

        // Don't flag the table's own PK (e.g. sales.sale_id → sales)
        const isSelfReference =
          tableName.toLowerCase().startsWith(referencedTable) ||
          referencedTable === tableName.toLowerCase();

        if (!isSelfReference) {
          foreignKeys.push({
            column: meta.sqlName,
            originalName: colName,
            likelyReferences: {
              table: referencedTable, // inferred table name
              column: `${referencedTable}_id`, // assumed PK naming
            },
            confidence: "high",
            basis: "naming_convention",
            sqlHint: `-- Potential FK: JOIN ${referencedTable} ON ${tableName}.${meta.sqlName} = ${referencedTable}.${referencedTable}_id`,
            cardinality: meta.uniqueCount || new Set(meta.sampleValues).size,
          });
          continue;
        }
      }

      // ── Pattern 2: column is all-integer and named like an identifier ──
      if (
        meta.type === "NUMBER" &&
        meta.isInteger &&
        (lower.endsWith("id") ||
          lower.endsWith("ref") ||
          lower.endsWith("code"))
      ) {
        foreignKeys.push({
          column: meta.sqlName,
          originalName: colName,
          likelyReferences: {
            table: "unknown — check schema",
            column: "id",
          },
          confidence: "low",
          basis: "numeric_id_heuristic",
          sqlHint: `-- Possible FK: ${meta.sqlName} may reference an external table's primary key`,
          cardinality: meta.distinctCount,
        });
      }
    }

    return foreignKeys;
  }

  /**
   * Analyzes numeric columns with business metric context
   */
  analyzeNumericColumn(values, semanticRole) {
    // ── Filter strictly valid numbers (respects new strict validation) ────
    const numbers = values
      .map((v) => (this.isNumberStrict(v) ? parseFloat(v) : null))
      .filter((n) => n !== null && !isNaN(n));

    const sorted = _.sortBy(numbers);
    const sum = _.sum(numbers);
    const mean = _.mean(numbers);
    const isMonetary = semanticRole === "revenue";

    return {
      min: _.min(numbers),
      max: _.max(numbers),
      mean: parseFloat(mean.toFixed(2)),
      median: this.calculateMedian(sorted),
      sum: parseFloat(sum.toFixed(2)),
      stdDev: parseFloat(this.calculateStdDev(numbers, mean).toFixed(2)),
      distinctCount: new Set(numbers).size,
      isInteger: numbers.every((n) => Number.isInteger(n)),
      isMonetary,

      // SQL aggregation hints for LLM
      aggregations: {
        recommended: this.getRecommendedAggregations(semanticRole),
        supported: ["SUM", "AVG", "MIN", "MAX", "COUNT", "STDDEV"],
      },

      // Help LLM understand scale
      scale: this.determineScale(numbers),

      // For trend analysis
      hasOutliers: this.detectOutliers(sorted).hasOutliers,
    };
  }

  /**
   * Analyzes date columns for time-series queries
   */
  analyzeDateColumn(values) {
    const dates = values
      .map((v) => new Date(v))
      .filter((d) => !isNaN(d.getTime()));
    const timestamps = dates.map((d) => d.getTime());
    const minDate = new Date(_.min(timestamps));
    const maxDate = new Date(_.max(timestamps));

    const granularity = this.detectDateGranularity(dates);
    const hasGaps = this.detectDateGaps(dates, granularity);

    return {
      min: minDate.toISOString().split("T")[0],
      max: maxDate.toISOString().split("T")[0],
      format: this.detectDateFormat(values[0]),
      granularity,
      distinctCount: new Set(dates.map((d) => d.toISOString().split("T")[0]))
        .size,
      hasGaps,

      // Time range helpers for LLM
      rangeInDays: Math.ceil((maxDate - minDate) / (1000 * 60 * 60 * 24)),

      // SQL date function hints
      dateOperations: {
        groupBy: this.suggestDateGrouping(granularity),
        filters: ["date_trunc", "BETWEEN", ">=", "<="],
      },
    };
  }

  /**
   * Analyzes categorical columns for GROUP BY operations
   */
  analyzeCategoryColumn(values) {
    const valueCounts = _.countBy(values);
    const uniqueValues = Object.keys(valueCounts);
    const sortedByFreq = _.orderBy(
      Object.entries(valueCounts),
      ([, count]) => count,
      "desc",
    );

    return {
      uniqueCount: uniqueValues.length,
      cardinality: this.determineCardinality(
        uniqueValues.length,
        values.length,
      ),
      topValues: sortedByFreq.slice(0, 10).map(([value, count]) => ({
        value,
        count,
        percentage: parseFloat(((count / values.length) * 100).toFixed(2)),
      })),
      isBoolean: uniqueValues.length === 2,

      // SQL operation hints
      operations: {
        groupBy: true,
        filter: true,
        orderBy: false, // Categories usually ordered by metric, not alphabetically
      },

      // Help LLM with "top N" queries
      suitableForTopN: uniqueValues.length > 3 && uniqueValues.length < 1000,
    };
  }

  /**
   * Analyzes text columns
   */
  analyzeTextColumn(values) {
    const lengths = values.map((v) => String(v).length);
    const distinctCount = new Set(values).size;

    return {
      avgLength: parseFloat(_.mean(lengths).toFixed(2)),
      minLength: _.min(lengths),
      maxLength: _.max(lengths),
      distinctCount,

      // Is this actually an ID field?
      likelyIdentifier: distinctCount === values.length && _.mean(lengths) < 50,

      // SQL operation hints
      operations: {
        groupBy: distinctCount < values.length * 0.5, // Only if not too unique
        filter: true,
        search: true, // LIKE, ILIKE operations
      },
    };
  }

  /**
   * Infers business context from column analysis
   */
  inferBusinessContext(columns, tableName) {
    const primaryMetric = this.detectPrimaryMetric(columns);
    const timeColumn = this.detectTimeColumn(columns);
    const dimensionColumns = this.detectDimensions(columns);
    const identifierColumns = this.detectIdentifiers(columns);

    return {
      datasetType: this.inferDatasetType(columns, tableName),
      primaryMetric,
      timeColumn,
      dimensions: dimensionColumns,
      identifiers: identifierColumns,

      // Common query patterns this data supports
      supportedAnalyses: this.determineSupportedAnalyses(
        columns,
        primaryMetric,
        timeColumn,
      ),

      // Relationships for JOIN operations (future multi-table support)
      potentialJoinKeys: identifierColumns,
    };
  }

  /**
   * Generates PostgreSQL CREATE TABLE statement
   */
  generatePostgreSQLSchema(columns, tableName) {
    const columnDefs = Object.entries(columns).map(([colName, meta]) => {
      const constraints = [];
      if (!meta.nullable) constraints.push("NOT NULL");

      return `  ${meta.sqlName} ${meta.sqlType}${
        constraints.length ? " " + constraints.join(" ") : ""
      }`;
    });

    const createTableSQL = `CREATE TABLE ${tableName} (\n${columnDefs.join(
      ",\n",
    )}\n);`;

    // Recommend indexes for common query patterns
    const indexes = this.recommendIndexes(columns, tableName);

    return {
      createTableSQL,
      indexes,
      insertTemplate: this.generateInsertTemplate(columns, tableName),
    };
  }

  /**
   * Generates query templates for common questions
   */
  generateQueryTemplates(columns, businessContext) {
    const templates = [];
    const { primaryMetric, timeColumn, dimensions } = businessContext;

    // Time series analysis
    if (timeColumn && primaryMetric) {
      templates.push({
        pattern: "Time trend analysis",
        example: `Show ${primaryMetric} trend over time`,
        sqlTemplate: `SELECT DATE_TRUNC('day', ${columns[timeColumn].sqlName}) as date, 
       SUM(${columns[primaryMetric].sqlName}) as total_${columns[primaryMetric].sqlName}
FROM {table}
GROUP BY date
ORDER BY date;`,
      });
    }

    // Top N analysis
    if (dimensions.length > 0 && primaryMetric) {
      const topDimension = dimensions[0];
      templates.push({
        pattern: "Top N analysis",
        example: `Top 10 ${topDimension} by ${primaryMetric}`,
        sqlTemplate: `SELECT ${columns[topDimension].sqlName}, 
       SUM(${columns[primaryMetric].sqlName}) as total
FROM {table}
GROUP BY ${columns[topDimension].sqlName}
ORDER BY total DESC
LIMIT 10;`,
      });
    }

    // Comparison queries
    if (timeColumn && primaryMetric) {
      templates.push({
        pattern: "Period comparison",
        example: `Compare ${primaryMetric} this month vs last month`,
        sqlTemplate: `SELECT 
  DATE_TRUNC('month', ${columns[timeColumn].sqlName}) as month,
  SUM(${columns[primaryMetric].sqlName}) as total
FROM {table}
WHERE ${columns[timeColumn].sqlName} >= CURRENT_DATE - INTERVAL '2 months'
GROUP BY month
ORDER BY month;`,
      });
    }

    return templates;
  }

  /**
   * Generates LLM instructions for SQL generation
   * ── UPDATED: now includes foreign key hints and data quality warnings ──
   */
  generateLLMInstructions(
    columns,
    businessContext,
    tableName,
    foreignKeys = [],
  ) {
    const { primaryMetric, timeColumn, dimensions } = businessContext;

    // Collect data quality warnings across all columns
    const qualityWarnings = Object.entries(columns)
      .filter(([, meta]) => meta.typeValidation?.hasDataQualityIssue)
      .map(
        ([name, meta]) => `- ${meta.sqlName}: ${meta.typeValidation.warning}`,
      );

    // Multi-valued column warnings
    const multiValueWarnings = Object.entries(columns)
      .filter(([, meta]) => meta.type === "MULTI_VALUE")
      .map(
        ([, meta]) =>
          `- ${meta.sqlName}: multi-valued column (delimiter: "${meta.delimiter}") — use unnest(string_to_array(...)) instead of direct GROUP BY`,
      );

    // FK join hints
    const fkHints = foreignKeys.map((fk) => fk.sqlHint);

    return {
      systemPrompt: `You are a SQL query generator for a ${
        businessContext.datasetType
      } dataset.
      
Table name: ${tableName}

Key columns:
${
  primaryMetric
    ? `- Primary metric: ${columns[primaryMetric].sqlName} (${columns[primaryMetric].sqlType}) - Use SUM/AVG for aggregation`
    : ""
}
${
  timeColumn
    ? `- Time column: ${columns[timeColumn].sqlName} (${columns[timeColumn].sqlType}) - Use for trends and date filtering`
    : ""
}
${
  dimensions.length > 0
    ? `- Dimensions: ${dimensions
        .map((d) => columns[d].sqlName)
        .join(", ")} - Use for GROUP BY`
    : ""
}
${
  fkHints.length > 0
    ? `\nPotential JOIN relationships:\n${fkHints.join("\n")}`
    : ""
}
${
  qualityWarnings.length > 0
    ? `\n⚠️  Data quality issues detected — cast carefully:\n${qualityWarnings.join("\n")}`
    : ""
}
${
  multiValueWarnings.length > 0
    ? `\n⚠️  Multi-valued columns — do NOT use directly in GROUP BY:\n${multiValueWarnings.join("\n")}`
    : ""
}

Guidelines:
1. Always use snake_case column names as shown above
2. For time trends, use DATE_TRUNC('day'/'week'/'month', ${
        timeColumn ? columns[timeColumn].sqlName : "date_column"
      })
3. For monetary values, use SUM() aggregation
4. For "top N" queries, use ORDER BY ... DESC LIMIT N
5. Return only valid PostgreSQL syntax
6. Include helpful column aliases
7. For columns with data quality warnings, cast to the correct type (e.g. TRY_CAST or NULLIF) before aggregating`,

      columnReference: Object.entries(columns).map(([original, meta]) => ({
        originalName: original,
        sqlName: meta.sqlName,
        type: meta.sqlType,
        semanticRole: meta.semanticRole,
        examples: meta.sampleValues,
        dataQualityWarning: meta.typeValidation?.warning || null,
        isMultiValued: meta.type === "MULTI_VALUE" || false,
      })),

      commonPatterns: this.generateQueryTemplates(columns, businessContext),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // HELPER METHODS
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Legacy detectColumnType — kept for backward compatibility.
   * Internal calls now use detectColumnTypeStrict instead.
   */
  detectColumnType(values) {
    const sample = values.slice(0, Math.min(100, values.length));

    const dateCount = sample.filter((v) => this.isDate(v)).length;
    if (dateCount / sample.length > 0.8) return "DATE";

    const numberCount = sample.filter((v) => this.isNumber(v)).length;
    if (numberCount / sample.length > 0.8) return "NUMBER";

    const uniqueCount = new Set(values).size;
    const cardinalityRatio = uniqueCount / values.length;

    if (cardinalityRatio < 0.05 || uniqueCount < 50) return "CATEGORY";

    return "TEXT";
  }

  detectSemanticRole(columnName, columnType) {
    const lowerName = columnName.toLowerCase();

    for (const [role, keywords] of Object.entries(this.semanticHints)) {
      if (keywords.some((kw) => lowerName.includes(kw))) {
        return role;
      }
    }

    if (columnType === "NUMBER") return "metric";
    if (columnType === "CATEGORY") return "dimension";
    if (columnType === "DATE") return "time";

    return "attribute";
  }

  mapToSQLType(columnType, values) {
    switch (columnType) {
      case "NUMBER": {
        const numbers = values
          .map((v) => parseFloat(v))
          .filter((n) => !isNaN(n));
        return numbers.every((n) => Number.isInteger(n))
          ? "INTEGER"
          : "DECIMAL(15,2)";
      }
      case "DATE":
        return "DATE";
      case "CATEGORY":
        return "VARCHAR(255)";
      case "TEXT": {
        const maxLen = Math.max(...values.map((v) => String(v).length));
        return maxLen > 255 ? "TEXT" : "VARCHAR(255)";
      }
      case "MULTI_VALUE":
        return "TEXT[]";
      default:
        return "TEXT";
    }
  }

  toSnakeCase(str) {
    return str
      .replace(/([A-Z])/g, "_$1")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "");
  }

  detectPrimaryMetric(columns) {
    const numericCols = Object.entries(columns).filter(
      ([, meta]) => meta.type === "NUMBER" && meta.semanticRole === "revenue",
    );

    if (numericCols.length > 0) return numericCols[0][0];

    const allNumeric = Object.entries(columns).filter(
      ([, meta]) => meta.type === "NUMBER",
    );

    return allNumeric.length > 0
      ? _.maxBy(allNumeric, ([, meta]) => meta.sum || 0)?.[0]
      : null;
  }

  detectTimeColumn(columns) {
    const dateCols = Object.entries(columns).filter(
      ([, meta]) => meta.type === "DATE",
    );

    if (dateCols.length === 0) return null;
    if (dateCols.length === 1) return dateCols[0][0];

    const timeKeywords = ["date", "created", "order", "transaction"];
    for (const kw of timeKeywords) {
      const match = dateCols.find(([name]) => name.toLowerCase().includes(kw));
      if (match) return match[0];
    }

    return dateCols[0][0];
  }

  detectDimensions(columns) {
    return Object.entries(columns)
      .filter(
        ([, meta]) =>
          (meta.type === "CATEGORY" &&
            meta.uniqueCount > 1 &&
            meta.uniqueCount < 1000) ||
          meta.semanticRole === "dimension",
      )
      .map(([name]) => name);
  }

  detectIdentifiers(columns) {
    return Object.entries(columns)
      .filter(
        ([name, meta]) =>
          (meta.type === "TEXT" && meta.likelyIdentifier) ||
          name.toLowerCase().includes("id") ||
          name.toLowerCase().includes("key"),
      )
      .map(([name]) => name);
  }

  inferDatasetType(columns, tableName) {
    const name = tableName.toLowerCase();
    const colNames = Object.keys(columns)
      .map((c) => c.toLowerCase())
      .join(" ");

    if (
      name.includes("sale") ||
      colNames.includes("revenue") ||
      colNames.includes("order")
    )
      return "sales";
    if (
      name.includes("marketing") ||
      colNames.includes("campaign") ||
      colNames.includes("ad")
    )
      return "marketing";
    if (name.includes("customer") || colNames.includes("client"))
      return "customer";
    if (name.includes("product") || colNames.includes("sku")) return "product";

    return "general";
  }

  determineSupportedAnalyses(columns, primaryMetric, timeColumn) {
    const supported = [];

    if (primaryMetric) supported.push("aggregation", "sum", "average");
    if (timeColumn) supported.push("time_series", "trend_analysis");
    if (primaryMetric && timeColumn)
      supported.push("period_comparison", "growth_rate");

    const dimensions = this.detectDimensions(columns);
    if (dimensions.length > 0 && primaryMetric)
      supported.push("top_n", "breakdown", "segmentation");

    return supported;
  }

  recommendIndexes(columns, tableName) {
    const indexes = [];

    const timeCol = this.detectTimeColumn(columns);
    if (timeCol) {
      indexes.push(
        `CREATE INDEX idx_${tableName}_${columns[timeCol].sqlName} ON ${tableName}(${columns[timeCol].sqlName});`,
      );
    }

    const categories = this.detectDimensions(columns);
    categories.slice(0, 2).forEach((col) => {
      indexes.push(
        `CREATE INDEX idx_${tableName}_${columns[col].sqlName} ON ${tableName}(${columns[col].sqlName});`,
      );
    });

    return indexes;
  }

  generateInsertTemplate(columns, tableName) {
    const cols = Object.values(columns).map((c) => c.sqlName);
    const placeholders = cols.map((_, i) => `$${i + 1}`);

    return `INSERT INTO ${tableName} (${cols.join(
      ", ",
    )}) VALUES (${placeholders.join(", ")});`;
  }

  getRecommendedAggregations(semanticRole) {
    switch (semanticRole) {
      case "revenue":
        return ["SUM", "AVG"];
      case "quantity":
        return ["SUM", "COUNT"];
      case "metric":
        return ["AVG", "SUM", "MIN", "MAX"];
      default:
        return ["COUNT"];
    }
  }

  determineScale(numbers) {
    const max = _.max(numbers);
    if (max < 1000) return "small";
    if (max < 1000000) return "medium";
    return "large";
  }

  suggestDateGrouping(granularity) {
    switch (granularity) {
      case "hour":
        return ["hour", "day"];
      case "day":
        return ["day", "week", "month"];
      case "month":
        return ["month", "quarter", "year"];
      default:
        return ["day", "month"];
    }
  }

  determineCardinality(uniqueCount, totalCount) {
    const ratio = uniqueCount / totalCount;
    if (ratio < 0.01) return "very_low";
    if (ratio < 0.1) return "low";
    if (ratio < 0.5) return "medium";
    return "high";
  }

  // Statistical helpers
  calculateMedian(sortedNumbers) {
    const mid = Math.floor(sortedNumbers.length / 2);
    return sortedNumbers.length % 2 === 0
      ? (sortedNumbers[mid - 1] + sortedNumbers[mid]) / 2
      : sortedNumbers[mid];
  }

  calculateStdDev(numbers, mean) {
    const squaredDiffs = numbers.map((n) => Math.pow(n - mean, 2));
    return Math.sqrt(_.mean(squaredDiffs));
  }

  detectOutliers(sortedNumbers) {
    const q1 = this.calculateMedian(
      sortedNumbers.slice(0, Math.floor(sortedNumbers.length / 2)),
    );
    const q3 = this.calculateMedian(
      sortedNumbers.slice(Math.ceil(sortedNumbers.length / 2)),
    );
    const iqr = q3 - q1;
    const lowerBound = q1 - 1.5 * iqr;
    const upperBound = q3 + 1.5 * iqr;

    const outliers = sortedNumbers.filter(
      (n) => n < lowerBound || n > upperBound,
    );
    return {
      hasOutliers: outliers.length > 0,
      count: outliers.length,
    };
  }

  // ── ORIGINAL (loose) helpers kept for legacy compatibility ───────────────

  isNumber(value) {
    return !isNaN(parseFloat(value)) && isFinite(value);
  }

  isDate(value) {
    if (this.datePatterns.some((pattern) => pattern.test(value))) {
      const date = new Date(value);
      return !isNaN(date.getTime());
    }
    return false;
  }

  // ── NEW strict validators used by detectColumnTypeStrict ─────────────────

  /**
   * Strict numeric check — the ENTIRE string must be a valid number.
   * Rejects "123abc", "$1,200", "1e2x", etc.
   */
  isNumberStrict(value) {
    const str = String(value).trim();
    // Allow optional leading minus, digits, optional single decimal point
    return /^-?\d+(\.\d+)?$/.test(str);
  }

  /**
   * Strict date check — value must match a known pattern AND parse successfully.
   */
  isDateStrict(value) {
    const str = String(value).trim();
    if (!this.datePatterns.some((pattern) => pattern.test(str))) return false;
    const date = new Date(str);
    return !isNaN(date.getTime());
  }

  detectDateFormat(sample) {
    if (/^\d{4}-\d{2}-\d{2}/.test(sample)) return "YYYY-MM-DD";
    if (/^\d{2}\/\d{2}\/\d{4}/.test(sample)) return "MM/DD/YYYY";
    return "ISO8601";
  }

  detectDateGranularity(dates) {
    if (dates.length < 2) return "day";

    const diffs = [];
    for (let i = 1; i < Math.min(dates.length, 10); i++) {
      diffs.push(dates[i] - dates[i - 1]);
    }

    const avgDiff = _.mean(diffs) / (1000 * 60 * 60 * 24); // Convert to days

    if (avgDiff < 1) return "hour";
    if (avgDiff < 7) return "day";
    if (avgDiff < 31) return "week";
    return "month";
  }

  detectDateGaps(dates, granularity) {
    // Simplified gap detection
    return dates.length < 10; // Placeholder
  }
}

export default SchemaAnalyzer;
