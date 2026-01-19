class InsightsAnalyser {
  //   constructor(data) {
  //     this.data = data;
  //   }
  async generateOverviewCard(
    client,
    datasetId,
    tableName,
    rowCount,
    columns,
    businessContext,
  ) {
    const numericCount = Object.values(columns).filter(
      (c) => c.type === "NUMBER",
    ).length;
    const categoryCount = Object.values(columns).filter(
      (c) => c.type === "CATEGORY",
    ).length;
    const dateCount = Object.values(columns).filter(
      (c) => c.type === "DATE",
    ).length;

    return {
      datasetId,
      insightType: "overview",
      title: "Dataset Overview",
      description: `Summary of your ${businessContext.datasetType} dataset`,
      sqlQuery: null,
      resultData: {
        totalRows: rowCount,
        totalColumns: Object.keys(columns).length,
        numericColumns: numericCount,
        categoryColumns: categoryCount,
        dateColumns: dateCount,
        datasetType: businessContext.datasetType,
      },
      chartType: "card",
      priority: 100,
      metadata: { isOverview: true },
    };
  }

  async generateMetricKPI(
    client,
    datasetId,
    tableName,
    metricMeta,
    metricName,
  ) {
    const query = `
      SELECT 
        SUM(${metricMeta.sqlName}) as total,
        AVG(${metricMeta.sqlName}) as average,
        MIN(${metricMeta.sqlName}) as minimum,
        MAX(${metricMeta.sqlName}) as maximum,
        COUNT(*) as record_count
      FROM ${tableName}
      WHERE ${metricMeta.sqlName} IS NOT NULL
    `;

    const result = await client.query(query);

    return {
      datasetId,
      insightType: "kpi",
      title: `${this.formatColumnName(metricName)} - Key Metrics`,
      description: `Summary statistics for ${this.formatColumnName(metricName)}`,
      sqlQuery: query,
      resultData: result.rows[0],
      chartType: "kpi_grid",
      priority: 95,
      metadata: {
        isMonetary: metricMeta.isMonetary,
        unit: metricMeta.isMonetary ? "currency" : "number",
      },
    };
  }

  async generateTimeTrend(
    client,
    datasetId,
    tableName,
    timeMeta,
    metricMeta,
    metricName,
  ) {
    // Determine best granularity based on date range
    const granularity =
      timeMeta.rangeInDays > 90
        ? "month"
        : timeMeta.rangeInDays > 30
          ? "week"
          : "day";

    const query = `
      SELECT 
        DATE_TRUNC('${granularity}', ${timeMeta.sqlName}) as period,
        SUM(${metricMeta.sqlName}) as total,
        AVG(${metricMeta.sqlName}) as average,
        COUNT(*) as count
      FROM ${tableName}
      WHERE ${timeMeta.sqlName} IS NOT NULL 
        AND ${metricMeta.sqlName} IS NOT NULL
      GROUP BY period
      ORDER BY period
    `;

    const result = await client.query(query);

    return {
      datasetId,
      insightType: "trend",
      title: `${this.formatColumnName(metricName)} Over Time`,
      description: `${this.capitalize(granularity)}ly trend of ${this.formatColumnName(metricName)}`,
      sqlQuery: query,
      resultData: result.rows,
      chartType: "line",
      priority: 90,
      metadata: { granularity, xAxis: "period", yAxis: "total" },
    };
  }

  async generateMovingAverage(
    client,
    datasetId,
    tableName,
    timeMeta,
    metricMeta,
    metricName,
  ) {
    const query = `
      SELECT 
        DATE_TRUNC('day', ${timeMeta.sqlName}) as date,
        SUM(${metricMeta.sqlName}) as daily_total,
        AVG(SUM(${metricMeta.sqlName})) OVER (
          ORDER BY DATE_TRUNC('day', ${timeMeta.sqlName})
          ROWS BETWEEN 6 PRECEDING AND CURRENT ROW
        ) as moving_avg_7day
      FROM ${tableName}
      WHERE ${timeMeta.sqlName} IS NOT NULL 
        AND ${metricMeta.sqlName} IS NOT NULL
      GROUP BY date
      ORDER BY date
    `;

    const result = await client.query(query);

    return {
      datasetId,
      insightType: "trend_smoothed",
      title: `${this.formatColumnName(metricName)} - 7-Day Moving Average`,
      description: "Smoothed trend showing the overall direction",
      sqlQuery: query,
      resultData: result.rows,
      chartType: "line_multi",
      priority: 85,
      metadata: {
        lines: ["daily_total", "moving_avg_7day"],
        xAxis: "date",
      },
    };
  }

  async generateGrowthRate(
    client,
    datasetId,
    tableName,
    timeMeta,
    metricMeta,
    metricName,
  ) {
    const granularity = timeMeta.rangeInDays > 90 ? "month" : "week";

    const query = `
      WITH period_totals AS (
        SELECT 
          DATE_TRUNC('${granularity}', ${timeMeta.sqlName}) as period,
          SUM(${metricMeta.sqlName}) as total
        FROM ${tableName}
        WHERE ${timeMeta.sqlName} IS NOT NULL 
          AND ${metricMeta.sqlName} IS NOT NULL
        GROUP BY period
      )
      SELECT 
        period,
        total,
        LAG(total) OVER (ORDER BY period) as previous_total,
        CASE 
          WHEN LAG(total) OVER (ORDER BY period) IS NOT NULL 
            AND LAG(total) OVER (ORDER BY period) != 0
          THEN ROUND(((total - LAG(total) OVER (ORDER BY period)) / 
                LAG(total) OVER (ORDER BY period) * 100)::numeric, 2)
          ELSE NULL
        END as growth_rate_pct
      FROM period_totals
      ORDER BY period
    `;

    const result = await client.query(query);

    return {
      datasetId,
      insightType: "growth",
      title: `${this.formatColumnName(metricName)} Growth Rate`,
      description: `${this.capitalize(granularity)}-over-${granularity} growth percentage`,
      sqlQuery: query,
      resultData: result.rows,
      chartType: "bar",
      priority: 80,
      metadata: {
        xAxis: "period",
        yAxis: "growth_rate_pct",
        unit: "percentage",
      },
    };
  }

  async generateDistribution(
    client,
    datasetId,
    tableName,
    metricMeta,
    metricName,
  ) {
    const query = `
      WITH stats AS (
        SELECT 
          MIN(${metricMeta.sqlName}) as min_val,
          MAX(${metricMeta.sqlName}) as max_val
        FROM ${tableName}
        WHERE ${metricMeta.sqlName} IS NOT NULL
      ),
      buckets AS (
        SELECT 
          WIDTH_BUCKET(
            ${metricMeta.sqlName},
            (SELECT min_val FROM stats),
            (SELECT max_val FROM stats),
            10
          ) as bucket,
          COUNT(*) as frequency
        FROM ${tableName}
        WHERE ${metricMeta.sqlName} IS NOT NULL
        GROUP BY bucket
      )
      SELECT 
        bucket,
        frequency,
        ROUND(
          ((SELECT min_val FROM stats) + 
           (bucket - 1) * ((SELECT max_val FROM stats) - (SELECT min_val FROM stats)) / 10.0)::numeric,
          2
        ) as bucket_start
      FROM buckets
      ORDER BY bucket
    `;

    const result = await client.query(query);

    return {
      datasetId,
      insightType: "distribution",
      title: `${this.formatColumnName(metricName)} Distribution`,
      description: "How values are spread across different ranges",
      sqlQuery: query,
      resultData: result.rows,
      chartType: "histogram",
      priority: 75,
      metadata: { xAxis: "bucket_start", yAxis: "frequency" },
    };
  }

  async generateTopN(
    client,
    datasetId,
    tableName,
    dimName,
    dimMeta,
    metricMeta,
    metricName,
  ) {
    const limit = Math.min(dimMeta.uniqueCount, 10);

    const query = `
      SELECT 
        ${dimMeta.sqlName} as category,
        SUM(${metricMeta.sqlName}) as total,
        AVG(${metricMeta.sqlName}) as average,
        COUNT(*) as count
      FROM ${tableName}
      WHERE ${dimMeta.sqlName} IS NOT NULL 
        AND ${metricMeta.sqlName} IS NOT NULL
      GROUP BY ${dimMeta.sqlName}
      ORDER BY total DESC
      LIMIT ${limit}
    `;

    const result = await client.query(query);

    return {
      datasetId,
      insightType: "top_n",
      title: `Top ${limit} ${this.formatColumnName(dimName)} by ${this.formatColumnName(metricName)}`,
      description: `Highest performing ${this.formatColumnName(dimName)} categories`,
      sqlQuery: query,
      resultData: result.rows,
      chartType: "bar",
      priority: 88,
      metadata: { xAxis: "category", yAxis: "total" },
    };
  }

  async generateComposition(
    client,
    datasetId,
    tableName,
    dimName,
    dimMeta,
    metricMeta,
    metricName,
  ) {
    const query = `
      SELECT 
        ${dimMeta.sqlName} as category,
        SUM(${metricMeta.sqlName}) as total,
        ROUND(
          (SUM(${metricMeta.sqlName}) * 100.0 / 
           SUM(SUM(${metricMeta.sqlName})) OVER ())::numeric,
          2
        ) as percentage
      FROM ${tableName}
      WHERE ${dimMeta.sqlName} IS NOT NULL 
        AND ${metricMeta.sqlName} IS NOT NULL
      GROUP BY ${dimMeta.sqlName}
      ORDER BY total DESC
    `;

    const result = await client.query(query);

    return {
      datasetId,
      insightType: "composition",
      title: `${this.formatColumnName(metricName)} by ${this.formatColumnName(dimName)}`,
      description: `Percentage breakdown across ${this.formatColumnName(dimName)}`,
      sqlQuery: query,
      resultData: result.rows,
      chartType: "pie",
      priority: 70,
      metadata: { labelField: "category", valueField: "total" },
    };
  }

  async generateMultiDimensional(
    client,
    datasetId,
    tableName,
    dim1Name,
    dim1Meta,
    dim2Name,
    dim2Meta,
    metricMeta,
    metricName,
  ) {
    const limit1 = Math.min(dim1Meta.uniqueCount, 10);
    const limit2 = Math.min(dim2Meta.uniqueCount, 5);

    const query = `
      WITH top_dim1 AS (
        SELECT ${dim1Meta.sqlName}
        FROM ${tableName}
        WHERE ${dim1Meta.sqlName} IS NOT NULL
          AND ${metricMeta.sqlName} IS NOT NULL
        GROUP BY ${dim1Meta.sqlName}
        ORDER BY SUM(${metricMeta.sqlName}) DESC
        LIMIT ${limit1}
      ),
      top_dim2 AS (
        SELECT ${dim2Meta.sqlName}
        FROM ${tableName}
        WHERE ${dim2Meta.sqlName} IS NOT NULL
          AND ${metricMeta.sqlName} IS NOT NULL
        GROUP BY ${dim2Meta.sqlName}
        ORDER BY SUM(${metricMeta.sqlName}) DESC
        LIMIT ${limit2}
      )
      SELECT 
        ${dim1Meta.sqlName} as dimension1,
        ${dim2Meta.sqlName} as dimension2,
        SUM(${metricMeta.sqlName}) as total
      FROM ${tableName}
      WHERE ${dim1Meta.sqlName} IN (SELECT ${dim1Meta.sqlName} FROM top_dim1)
        AND ${dim2Meta.sqlName} IN (SELECT ${dim2Meta.sqlName} FROM top_dim2)
        AND ${metricMeta.sqlName} IS NOT NULL
      GROUP BY ${dim1Meta.sqlName}, ${dim2Meta.sqlName}
      ORDER BY dimension1, total DESC
    `;

    const result = await client.query(query);

    return {
      datasetId,
      insightType: "multi_dimensional",
      title: `${this.formatColumnName(metricName)} by ${this.formatColumnName(dim1Name)} & ${this.formatColumnName(dim2Name)}`,
      description: `Breakdown across two dimensions`,
      sqlQuery: query,
      resultData: result.rows,
      chartType: "stacked_bar",
      priority: 65,
      metadata: {
        xAxis: "dimension1",
        yAxis: "total",
        stackBy: "dimension2",
      },
    };
  }

  async generateCategoryTrend(
    client,
    datasetId,
    tableName,
    timeMeta,
    dimName,
    dimMeta,
    metricMeta,
    metricName,
  ) {
    const granularity = timeMeta.rangeInDays > 90 ? "month" : "week";
    const topN = Math.min(dimMeta.uniqueCount, 5);

    const query = `
      WITH top_categories AS (
        SELECT ${dimMeta.sqlName}
        FROM ${tableName}
        WHERE ${dimMeta.sqlName} IS NOT NULL
          AND ${metricMeta.sqlName} IS NOT NULL
        GROUP BY ${dimMeta.sqlName}
        ORDER BY SUM(${metricMeta.sqlName}) DESC
        LIMIT ${topN}
      )
      SELECT 
        DATE_TRUNC('${granularity}', ${timeMeta.sqlName}) as period,
        ${dimMeta.sqlName} as category,
        SUM(${metricMeta.sqlName}) as total
      FROM ${tableName}
      WHERE ${dimMeta.sqlName} IN (SELECT ${dimMeta.sqlName} FROM top_categories)
        AND ${timeMeta.sqlName} IS NOT NULL 
        AND ${metricMeta.sqlName} IS NOT NULL
      GROUP BY period, ${dimMeta.sqlName}
      ORDER BY period, total DESC
    `;

    const result = await client.query(query);

    return {
      datasetId,
      insightType: "category_trend",
      title: `${this.formatColumnName(metricName)} Trend by Top ${this.formatColumnName(dimName)}`,
      description: `Time series comparison across top categories`,
      sqlQuery: query,
      resultData: result.rows,
      chartType: "line_multi_series",
      priority: 78,
      metadata: {
        xAxis: "period",
        yAxis: "total",
        seriesBy: "category",
      },
    };
  }

  async generateCorrelation(
    client,
    datasetId,
    tableName,
    col1Name,
    col1Meta,
    col2Name,
    col2Meta,
  ) {
    const query = `
      SELECT 
        ${col1Meta.sqlName} as x_value,
        ${col2Meta.sqlName} as y_value
      FROM ${tableName}
      WHERE ${col1Meta.sqlName} IS NOT NULL 
        AND ${col2Meta.sqlName} IS NOT NULL
      LIMIT 500
    `;

    const result = await client.query(query);

    return {
      datasetId,
      insightType: "correlation",
      title: `${this.formatColumnName(col1Name)} vs ${this.formatColumnName(col2Name)}`,
      description: "Relationship between two numeric variables",
      sqlQuery: query,
      resultData: result.rows,
      chartType: "scatter",
      priority: 60,
      metadata: { xAxis: "x_value", yAxis: "y_value" },
    };
  }

  async generateDataQuality(client, datasetId, tableName, columns) {
    const columnChecks = Object.entries(columns)
      .map(
        ([name, meta]) =>
          `SUM(CASE WHEN ${meta.sqlName} IS NULL THEN 1 ELSE 0 END) as ${meta.sqlName}_nulls`,
      )
      .join(",\n        ");

    const query = `
      SELECT 
        COUNT(*) as total_rows,
        ${columnChecks}
      FROM ${tableName}
    `;

    const result = await client.query(query);

    // Transform to array format
    const qualityData = Object.entries(columns).map(([name, meta]) => ({
      column: name,
      null_count: result.rows[0][`${meta.sqlName}_nulls`],
      null_percentage: (
        (result.rows[0][`${meta.sqlName}_nulls`] / result.rows[0].total_rows) *
        100
      ).toFixed(2),
      completeness: (
        100 -
        (result.rows[0][`${meta.sqlName}_nulls`] / result.rows[0].total_rows) *
          100
      ).toFixed(2),
    }));

    return {
      datasetId,
      insightType: "data_quality",
      title: "Data Completeness",
      description: "Percentage of non-null values per column",
      sqlQuery: query,
      resultData: qualityData,
      chartType: "bar_horizontal",
      priority: 55,
      metadata: { xAxis: "completeness", yAxis: "column" },
    };
  }

  async generateStatsSummary(
    client,
    datasetId,
    tableName,
    numericCols,
    columns,
  ) {
    const statSelects = numericCols
      .slice(0, 5)
      .map((col) => {
        const meta = columns[col];
        return `
        '${col}' as column_name,
        MIN(${meta.sqlName}) as min,
        MAX(${meta.sqlName}) as max,
        AVG(${meta.sqlName}) as mean,
        STDDEV(${meta.sqlName}) as std_dev
      `;
      })
      .join(" UNION ALL SELECT ");

    const query = `
      SELECT ${statSelects}
      FROM ${tableName}
    `;

    const result = await client.query(query);

    return {
      datasetId,
      insightType: "statistics",
      title: "Statistical Summary",
      description: "Key statistics for numeric columns",
      sqlQuery: query,
      resultData: result.rows,
      chartType: "table",
      priority: 50,
      metadata: { isTable: true },
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // UTILITY METHODS
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Safely execute insight generation with error handling
   */
  async safeGenerateInsight(generatorFn, insightName) {
    try {
      return await generatorFn();
    } catch (error) {
      console.error(`⚠️  Failed to generate ${insightName}:`, error.message);
      console.error("SQL Error:", error.query || "No query available");
      return null; // Return null to skip this insight
    }
  }

  formatColumnName(name) {
    return name.replace(/_/g, " ").replace(/\b\w/g, (l) => l.toUpperCase());
  }

  capitalize(str) {
    return str.charAt(0).toUpperCase() + str.slice(1);
  }
}

export default InsightsAnalyser;
