// ═══════════════════════════════════════════════════════════════════════════
// SCHEMA ANALYZER FOR TEXT-TO-SQL SYSTEM
// Purpose: Generate rich metadata that helps LLM write accurate SQL queries
// ═══════════════════════════════════════════════════════════════════════════

import _ from "lodash";

// PostgreSQL keywords that can't be used as an unquoted column name, plus the
// write keywords SafeSqlExecutor rejects (so a column called "update" doesn't
// make every AI query on it fail).
const RESERVED_WORDS = new Set(
  `all analyse analyze and any array as asc asymmetric authorization binary both
  case cast check collate collation column concurrently constraint create cross
  current_catalog current_date current_role current_schema current_time
  current_timestamp current_user default deferrable desc distinct do else end
  except false fetch for foreign freeze from full grant group having ilike in
  initially inner intersect into is isnull join lateral leading left like limit
  localtime localtimestamp natural not notnull null offset on only or order outer
  overlaps placing primary references returning right select session_user similar
  some symmetric system_user table tablesample then to trailing true union unique
  user using variadic verbose when where window with
  insert update delete merge drop alter truncate copy call execute prepare
  deallocate lock vacuum reindex cluster refresh listen notify set reset`.split(
    /\s+/,
  ),
);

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
      businessContext
    );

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

      // LLM instruction hints
      llmInstructions: this.generateLLMInstructions(
        columns,
        businessContext,
        tableName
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
    const usedSqlNames = new Set();

    for (const colName of columnNames) {
      const sqlName = this.toSqlIdentifier(colName, usedSqlNames);
      const values = data
        .map((row) => row[colName])
        .filter((v) => v !== null && v !== undefined && v !== "");
      const nonNullCount = values.length;

      if (nonNullCount === 0) {
        analyzed[colName] = {
          originalName: colName,
          sqlName,
          type: "UNKNOWN",
          sqlType: "TEXT",
          nullable: true,
          nullCount: data.length,
          semanticRole: "unknown",
        };
        continue;
      }

      const columnType = this.detectColumnType(values);
      const semanticRole = this.detectSemanticRole(colName, columnType);
      const sqlType = this.mapToSQLType(columnType, values);

      const baseMetadata = {
        originalName: colName,
        sqlName,
        type: columnType,
        sqlType,
        semanticRole,
        nullable: data.length > nonNullCount,
        nullCount: data.length - nonNullCount,
        nullPercentage: parseFloat(
          (((data.length - nonNullCount) / data.length) * 100).toFixed(2)
        ),
        sampleValues: _.sampleSize(values, 3),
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

  /**
   * Analyzes numeric columns with business metric context
   */
  analyzeNumericColumn(values, semanticRole) {
    const numbers = values.map((v) => parseFloat(v)).filter((n) => !isNaN(n));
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
      "desc"
    );

    return {
      uniqueCount: uniqueValues.length,
      cardinality: this.determineCardinality(
        uniqueValues.length,
        values.length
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
        timeColumn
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
      ",\n"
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
   */
  generateLLMInstructions(columns, businessContext, tableName) {
    const { primaryMetric, timeColumn, dimensions } = businessContext;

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

Guidelines:
1. Always use snake_case column names as shown above
2. For time trends, use DATE_TRUNC('day'/'week'/'month', ${
        timeColumn ? columns[timeColumn].sqlName : "date_column"
      })
3. For monetary values, use SUM() aggregation
4. For "top N" queries, use ORDER BY ... DESC LIMIT N
5. Return only valid PostgreSQL syntax
6. Include helpful column aliases`,

      columnReference: Object.entries(columns).map(([original, meta]) => ({
        originalName: original,
        sqlName: meta.sqlName,
        type: meta.sqlType,
        semanticRole: meta.semanticRole,
        examples: meta.sampleValues,
      })),

      commonPatterns: this.generateQueryTemplates(columns, businessContext),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // HELPER METHODS
  // ═══════════════════════════════════════════════════════════════════════════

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
      case "NUMBER":
        const numbers = values
          .map((v) => parseFloat(v))
          .filter((n) => !isNaN(n));
        return numbers.every((n) => Number.isInteger(n))
          ? "INTEGER"
          : "DECIMAL(15,2)";
      case "DATE":
        return "DATE";
      case "CATEGORY":
        return "VARCHAR(255)";
      case "TEXT":
        const maxLen = Math.max(...values.map((v) => String(v).length));
        return maxLen > 255 ? "TEXT" : "VARCHAR(255)";
      default:
        return "TEXT";
    }
  }

  toSnakeCase(str) {
    return String(str)
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "");
  }

  /**
   * Column names go into SQL unquoted, so they must be valid, non-reserved
   * and unique within the table ("Order", "2023 Sales" and a duplicated
   * header would all break CREATE TABLE otherwise).
   */
  toSqlIdentifier(str, usedNames) {
    let name = this.toSnakeCase(str).slice(0, 50) || "unnamed_column";
    if (/^[0-9]/.test(name)) name = `c_${name}`;
    if (RESERVED_WORDS.has(name)) name = `${name}_col`;

    let unique = name;
    for (let i = 2; usedNames.has(unique); i++) unique = `${name}_${i}`;
    usedNames.add(unique);
    return unique;
  }

  detectPrimaryMetric(columns) {
    const numericCols = Object.entries(columns).filter(
      ([, meta]) => meta.type === "NUMBER" && meta.semanticRole === "revenue"
    );

    // "price" / "cost" also count as revenue, but a per-unit value is a poor
    // headline metric (summing unit prices means nothing), so prefer real
    // totals like revenue / sales / amount, then the largest sum.
    if (numericCols.length > 0) {
      const [best] = [...numericCols].sort(
        ([nameA, metaA], [nameB, metaB]) =>
          this.metricNameScore(nameB) - this.metricNameScore(nameA) ||
          (metaB.sum || 0) - (metaA.sum || 0)
      );
      return best[0];
    }

    const allNumeric = Object.entries(columns).filter(
      ([, meta]) => meta.type === "NUMBER"
    );

    return allNumeric.length > 0
      ? _.maxBy(allNumeric, ([, meta]) => meta.sum || 0)?.[0]
      : null;
  }

  metricNameScore(name) {
    const lower = name.toLowerCase();
    let score = 0;
    if (/revenue|sales|total|amount|income/.test(lower)) score += 2;
    if (/unit|per_|_per|rate|avg|average|pct|percent|discount|\bid\b|_id$/.test(lower))
      score -= 2;
    return score;
  }

  detectTimeColumn(columns) {
    const dateCols = Object.entries(columns).filter(
      ([, meta]) => meta.type === "DATE"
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
          meta.semanticRole === "dimension"
      )
      .map(([name]) => name);
  }

  detectIdentifiers(columns) {
    return Object.entries(columns)
      .filter(
        ([name, meta]) =>
          (meta.type === "TEXT" && meta.likelyIdentifier) ||
          name.toLowerCase().includes("id") ||
          name.toLowerCase().includes("key")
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
        `CREATE INDEX ON ${tableName}(${columns[timeCol].sqlName});`
      );
    }

    const categories = this.detectDimensions(columns);
    categories.slice(0, 2).forEach((col) => {
      indexes.push(
        `CREATE INDEX ON ${tableName}(${columns[col].sqlName});`
      );
    });

    return indexes;
  }

  generateInsertTemplate(columns, tableName) {
    const cols = Object.values(columns).map((c) => c.sqlName);
    const placeholders = cols.map((_, i) => `$${i + 1}`);

    return `INSERT INTO ${tableName} (${cols.join(
      ", "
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
      sortedNumbers.slice(0, Math.floor(sortedNumbers.length / 2))
    );
    const q3 = this.calculateMedian(
      sortedNumbers.slice(Math.ceil(sortedNumbers.length / 2))
    );
    const iqr = q3 - q1;
    const lowerBound = q1 - 1.5 * iqr;
    const upperBound = q3 + 1.5 * iqr;

    const outliers = sortedNumbers.filter(
      (n) => n < lowerBound || n > upperBound
    );
    return {
      hasOutliers: outliers.length > 0,
      count: outliers.length,
    };
  }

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
