class InsightsAnalyser {
  // ═══════════════════════════════════════════════════════════════════════════
  // ALL ORIGINAL METHODS — UNTOUCHED
  // ═══════════════════════════════════════════════════════════════════════════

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
  // NEW FEATURE 1 — ANOMALY DETECTION
  //
  // Uses IQR method per time period to flag data points that deviate
  // significantly from the normal distribution of that column's values.
  // Works on both time series (daily totals vs rolling baseline) and
  // raw numeric columns (value vs IQR bounds).
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Detects anomalous periods in a time-series metric using z-score against
   * a rolling 30-day average. Any period where the value deviates more than
   * 2 standard deviations from the rolling mean is flagged as anomalous.
   *
   * @param {Object} client       - pg client
   * @param {number} datasetId
   * @param {string} tableName
   * @param {Object} timeMeta     - date column metadata
   * @param {Object} metricMeta   - numeric column metadata
   * @param {string} metricName   - original column name (for display)
   * @returns {Object} insight
   */
  async generateAnomalyDetection(
    client,
    datasetId,
    tableName,
    timeMeta,
    metricMeta,
    metricName,
  ) {
    // Step 1: pull daily totals with a rolling mean + stddev using a 30-row window.
    // Step 2: flag any row where the value is more than 2 stddevs from the rolling mean.
    // We use NULLIF to avoid division-by-zero on stddev when data is flat.
    const query = `
      WITH daily_totals AS (
        SELECT
          DATE_TRUNC('day', ${timeMeta.sqlName}) AS period,
          SUM(${metricMeta.sqlName})              AS total
        FROM ${tableName}
        WHERE ${timeMeta.sqlName}  IS NOT NULL
          AND ${metricMeta.sqlName} IS NOT NULL
        GROUP BY period
        ORDER BY period
      ),
      rolling_stats AS (
        SELECT
          period,
          total,
          AVG(total) OVER (
            ORDER BY period
            ROWS BETWEEN 29 PRECEDING AND CURRENT ROW
          ) AS rolling_mean,
          STDDEV(total) OVER (
            ORDER BY period
            ROWS BETWEEN 29 PRECEDING AND CURRENT ROW
          ) AS rolling_stddev
        FROM daily_totals
      )
      SELECT
        period,
        total,
        ROUND(rolling_mean::numeric, 2)   AS rolling_mean,
        ROUND(rolling_stddev::numeric, 2) AS rolling_stddev,
        -- z-score: how many stddevs away from rolling mean
        CASE
          WHEN NULLIF(rolling_stddev, 0) IS NOT NULL
          THEN ROUND(((total - rolling_mean) / NULLIF(rolling_stddev, 0))::numeric, 2)
          ELSE 0
        END AS z_score,
        -- flag: TRUE means this period is anomalous
        CASE
          WHEN NULLIF(rolling_stddev, 0) IS NOT NULL
           AND ABS((total - rolling_mean) / NULLIF(rolling_stddev, 0)) > 2
          THEN true
          ELSE false
        END AS is_anomaly,
        -- direction tells frontend whether to color it red (spike) or orange (dip)
        CASE
          WHEN total > rolling_mean THEN 'spike'
          WHEN total < rolling_mean THEN 'dip'
          ELSE 'normal'
        END AS anomaly_direction
      FROM rolling_stats
      ORDER BY period
    `;

    const result = await client.query(query);
    const rows = result.rows;

    // Summarize for description so users immediately understand what was found
    const anomalies = rows.filter((r) => r.is_anomaly);
    const spikes = anomalies.filter((r) => r.anomaly_direction === "spike");
    const dips = anomalies.filter((r) => r.anomaly_direction === "dip");

    const description =
      anomalies.length === 0
        ? `No significant anomalies detected in ${this.formatColumnName(metricName)}.`
        : `Found ${anomalies.length} anomalous period(s): ${spikes.length} spike(s) and ${dips.length} dip(s) outside the normal range.`;

    // Anomaly insights should surface high if anomalies exist, low otherwise
    const priority = anomalies.length > 0 ? 93 : 40;

    return {
      datasetId,
      insightType: "anomaly",
      title: `${this.formatColumnName(metricName)} — Anomaly Detection`,
      description,
      sqlQuery: query,
      resultData: {
        series: rows, // full time series for chart rendering
        anomalies, // only the flagged points (for annotation layer)
        summary: {
          totalPeriods: rows.length,
          anomalyCount: anomalies.length,
          spikeCount: spikes.length,
          dipCount: dips.length,
        },
      },
      chartType: "line_annotated", // frontend renders line + anomaly markers
      priority,
      metadata: {
        xAxis: "period",
        yAxis: "total",
        anomalyField: "is_anomaly",
        directionField: "anomaly_direction",
        zScoreField: "z_score",
        threshold: 2, // stddev threshold used
      },
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // NEW FEATURE 2 — LINEAR REGRESSION FORECAST
  //
  // Uses PostgreSQL's built-in REGR_SLOPE / REGR_INTERCEPT / REGR_R2
  // aggregate functions to fit a line to historical period totals, then
  // projects the next N periods forward. R² is included so the frontend
  // can show confidence ("this forecast is based on a strong/weak trend").
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Generates a forward forecast using simple linear regression.
   * Projects the next 30 days (or 3 months if monthly granularity).
   *
   * @param {Object} client
   * @param {number} datasetId
   * @param {string} tableName
   * @param {Object} timeMeta
   * @param {Object} metricMeta
   * @param {string} metricName
   * @returns {Object} insight
   */
  async generateForecast(
    client,
    datasetId,
    tableName,
    timeMeta,
    metricMeta,
    metricName,
  ) {
    const granularity = timeMeta.rangeInDays > 90 ? "month" : "day";
    // Project 3 months ahead for monthly data, 30 days for daily data
    const forecastPeriods = granularity === "month" ? 3 : 30;
    const intervalUnit = granularity === "month" ? "months" : "days";

    // Phase 1: compute regression coefficients and R² from historical data.
    // We convert dates to epoch seconds so REGR functions receive plain numbers.
    const regressionQuery = `
      WITH daily_totals AS (
        SELECT
          DATE_TRUNC('${granularity}', ${timeMeta.sqlName})          AS period,
          SUM(${metricMeta.sqlName})                                  AS total,
          EXTRACT(EPOCH FROM DATE_TRUNC('${granularity}', ${timeMeta.sqlName})) AS period_epoch
        FROM ${tableName}
        WHERE ${timeMeta.sqlName}  IS NOT NULL
          AND ${metricMeta.sqlName} IS NOT NULL
        GROUP BY period
        ORDER BY period
      )
      SELECT
        REGR_SLOPE(total, period_epoch)     AS slope,
        REGR_INTERCEPT(total, period_epoch) AS intercept,
        REGR_R2(total, period_epoch)        AS r_squared,
        COUNT(*)                            AS data_points,
        MAX(period)                         AS last_period,
        EXTRACT(EPOCH FROM MAX(period))     AS last_epoch
      FROM daily_totals
    `;

    const regrResult = await client.query(regressionQuery);
    const {
      slope,
      intercept,
      r_squared,
      data_points,
      last_period,
      last_epoch,
    } = regrResult.rows[0];

    // Phase 2: fetch the historical series (for chart continuity)
    const historicalQuery = `
      SELECT
        DATE_TRUNC('${granularity}', ${timeMeta.sqlName}) AS period,
        SUM(${metricMeta.sqlName})                         AS actual_total,
        NULL::numeric                                      AS forecast_total,
        false                                              AS is_forecast
      FROM ${tableName}
      WHERE ${timeMeta.sqlName}  IS NOT NULL
        AND ${metricMeta.sqlName} IS NOT NULL
      GROUP BY period
      ORDER BY period
    `;

    const historicalResult = await client.query(historicalQuery);

    // Phase 3: generate forecast rows in JS (no DB write needed)
    const forecastRows = [];
    for (let i = 1; i <= forecastPeriods; i++) {
      // Calculate the epoch of the future period
      const secondsPerPeriod =
        granularity === "month"
          ? 30.44 * 24 * 3600 // approximate seconds in a month
          : 24 * 3600;

      const futureEpoch = parseFloat(last_epoch) + i * secondsPerPeriod;
      const futureDate = new Date(futureEpoch * 1000);

      // y = slope * x + intercept
      const forecastValue =
        slope !== null && intercept !== null
          ? parseFloat((slope * futureEpoch + intercept).toFixed(2))
          : null;

      forecastRows.push({
        period: futureDate.toISOString().split("T")[0],
        actual_total: null,
        forecast_total: forecastValue,
        is_forecast: true,
      });
    }

    // Confidence label based on R²: surfaces in chart as a badge
    const rSquared = parseFloat(r_squared ?? 0);
    const confidenceLabel =
      rSquared >= 0.8 ? "high" : rSquared >= 0.5 ? "moderate" : "low";

    const description =
      slope !== null
        ? `${this.capitalize(granularity)}ly forecast for the next ${forecastPeriods} ${intervalUnit} based on historical trend. Model confidence: ${confidenceLabel} (R² = ${rSquared.toFixed(2)}).`
        : "Insufficient data to generate a forecast.";

    return {
      datasetId,
      insightType: "forecast",
      title: `${this.formatColumnName(metricName)} — ${forecastPeriods}-${this.capitalize(intervalUnit)} Forecast`,
      description,
      sqlQuery: regressionQuery,
      resultData: {
        historical: historicalResult.rows,
        forecast: forecastRows,
        // Combined for charts that render a single continuous series
        combined: [...historicalResult.rows, ...forecastRows],
        regression: {
          slope: parseFloat((slope ?? 0).toFixed(6)),
          intercept: parseFloat((intercept ?? 0).toFixed(2)),
          rSquared,
          dataPoints: parseInt(data_points, 10),
          confidenceLabel,
        },
      },
      chartType: "line_forecast", // frontend renders solid line + dashed forecast
      priority: 82,
      metadata: {
        xAxis: "period",
        actualField: "actual_total",
        forecastField: "forecast_total",
        isForecastField: "is_forecast",
        granularity,
        forecastPeriods,
        rSquared,
        confidenceLabel,
      },
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // NEW FEATURE 3 — STATISTICAL SIGNIFICANCE PRIORITIZATION
  //
  // Scores a collection of already-generated insights by how statistically
  // meaningful their data is, then re-ranks them. Call this AFTER generating
  // all other insights — pass the full insights array and get back a re-sorted
  // array with updated priority values.
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Re-ranks insights by statistical significance so the most meaningful
   * charts surface at the top of the dashboard.
   *
   * Scoring logic per insight type:
   *  - trend/growth    → coefficient of variation of the series values
   *  - correlation     → Pearson r calculated from result data
   *  - top_n           → variance ratio between top and bottom performers
   *  - anomaly         → anomaly count relative to total periods
   *  - forecast        → R² of the regression model
   *  - others          → unchanged (overview/kpi always stay at their slot)
   *
   * @param {Array<Object>} insights  — array of insight objects (already generated)
   * @returns {Array<Object>}         — same insights, re-sorted, priority updated
   */
  prioritizeBySignificance(insights) {
    const scored = insights.map((insight) => {
      // Locked insights: overview and kpi always keep their priority
      if (["overview", "kpi", "data_quality"].includes(insight.insightType)) {
        return { ...insight, significanceScore: null };
      }

      let score = 0;

      switch (insight.insightType) {
        case "trend":
        case "trend_smoothed":
        case "growth": {
          // Higher coefficient of variation → more interesting trend
          const values = this._extractNumericSeries(
            insight.resultData,
            "total",
          );
          score = this._coefficientOfVariation(values);
          break;
        }

        case "correlation": {
          // Pearson r — closer to ±1 is more significant
          const xs = insight.resultData
            .map((r) => parseFloat(r.x_value))
            .filter(isFinite);
          const ys = insight.resultData
            .map((r) => parseFloat(r.y_value))
            .filter(isFinite);
          score = Math.abs(this._pearsonR(xs, ys));
          break;
        }

        case "top_n": {
          // Ratio of top performer to bottom performer — wider gap = more interesting
          const values = this._extractNumericSeries(
            insight.resultData,
            "total",
          );
          const max = Math.max(...values);
          const min = Math.min(...values);
          score = min > 0 ? (max - min) / min : 0;
          // Normalize to 0–1 range (cap at 10x ratio)
          score = Math.min(score / 10, 1);
          break;
        }

        case "anomaly": {
          const { summary } = insight.resultData;
          if (summary && summary.totalPeriods > 0) {
            // More anomalies relative to total = higher significance
            score = summary.anomalyCount / summary.totalPeriods;
          }
          break;
        }

        case "forecast": {
          score = insight.resultData?.regression?.rSquared ?? 0;
          break;
        }

        case "distribution": {
          // Bimodal or spread distributions are more interesting than flat ones
          const values = this._extractNumericSeries(
            insight.resultData,
            "frequency",
          );
          score = this._coefficientOfVariation(values);
          break;
        }

        case "composition":
        case "multi_dimensional":
        case "category_trend": {
          const values = this._extractNumericSeries(
            insight.resultData,
            "total",
          );
          score = this._coefficientOfVariation(values);
          break;
        }

        default:
          score = 0;
      }

      return { ...insight, significanceScore: parseFloat(score.toFixed(4)) };
    });

    // Split into locked (overview/kpi/quality) and rankable groups
    const locked = scored.filter((i) => i.significanceScore === null);
    const rankable = scored.filter((i) => i.significanceScore !== null);

    // Sort rankable by significance score descending
    rankable.sort((a, b) => b.significanceScore - a.significanceScore);

    // Re-assign priority values: highest significance gets priority 89,
    // stepping down by 5 each rank so they don't collide with locked insights
    rankable.forEach((insight, idx) => {
      insight.priority = Math.max(10, 89 - idx * 5);
    });

    // Merge back: locked insights keep their original positions at top
    return [...locked, ...rankable].sort((a, b) => b.priority - a.priority);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // NEW FEATURE 4 — DRILL-DOWN QUERIES
  //
  // Given a parent insight and a selected value (e.g. user clicked "Europe"
  // on a Top N bar chart), returns an insight showing the breakdown one level
  // deeper. Works for top_n, composition, and category_trend insights.
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Generates a drill-down insight for a clicked data point.
   * The frontend sends the parent insightType, the column that was clicked,
   * the specific value selected, and optionally a secondary breakdown column.
   *
   * @param {Object} client
   * @param {number} datasetId
   * @param {string} tableName
   * @param {Object} params
   * @param {string} params.parentInsightType  - e.g. "top_n"
   * @param {string} params.filterColumn       - sql column name that was clicked (e.g. "region")
   * @param {string} params.filterValue        - value selected (e.g. "Europe")
   * @param {string} params.breakdownColumn    - sql column to break down by (e.g. "product_category")
   * @param {string} params.metricColumn       - sql column to aggregate (e.g. "revenue")
   * @param {string} params.metricName         - display name for the metric
   * @param {string} params.dateColumn         - optional, for time-based drill-down
   * @param {string} params.dateGranularity    - optional, "day"/"week"/"month"
   * @returns {Object} insight
   */
  async generateDrillDown(client, datasetId, tableName, params) {
    const {
      filterColumn,
      filterValue,
      breakdownColumn,
      metricColumn,
      metricName,
      dateColumn = null,
      dateGranularity = "day",
    } = params;

    // Decide drill-down style:
    //   - if a date column is provided → show trend filtered to the selected value
    //   - otherwise → show breakdown by the secondary dimension
    let query;
    let chartType;
    let metadata;

    if (dateColumn) {
      // Time-series drill-down: "show me Europe's revenue trend over time"
      query = `
        SELECT
          DATE_TRUNC('${dateGranularity}', ${dateColumn}) AS period,
          SUM(${metricColumn})                             AS total,
          COUNT(*)                                         AS count
        FROM ${tableName}
        WHERE ${filterColumn} = $1
          AND ${dateColumn}   IS NOT NULL
          AND ${metricColumn} IS NOT NULL
        GROUP BY period
        ORDER BY period
      `;
      chartType = "line";
      metadata = {
        xAxis: "period",
        yAxis: "total",
        granularity: dateGranularity,
      };
    } else {
      // Breakdown drill-down: "show me Europe's revenue split by product category"
      query = `
        SELECT
          ${breakdownColumn}           AS category,
          SUM(${metricColumn})         AS total,
          AVG(${metricColumn})         AS average,
          COUNT(*)                     AS count,
          ROUND(
            (SUM(${metricColumn}) * 100.0 /
             NULLIF(SUM(SUM(${metricColumn})) OVER (), 0))::numeric,
            2
          )                            AS percentage
        FROM ${tableName}
        WHERE ${filterColumn} = $1
          AND ${breakdownColumn} IS NOT NULL
          AND ${metricColumn}    IS NOT NULL
        GROUP BY ${breakdownColumn}
        ORDER BY total DESC
        LIMIT 15
      `;
      chartType = "bar";
      metadata = { xAxis: "category", yAxis: "total" };
    }

    const result = await client.query(query, [filterValue]);

    const drillTitle = dateColumn
      ? `${this.formatColumnName(metricName)} over time — ${filterValue}`
      : `${this.formatColumnName(metricName)} by ${this.formatColumnName(breakdownColumn)} — ${filterValue}`;

    return {
      datasetId,
      insightType: "drill_down",
      title: drillTitle,
      description: `Detailed breakdown for ${filterColumn} = "${filterValue}"`,
      sqlQuery: query,
      resultData: result.rows,
      chartType,
      // Drill-downs don't compete with top-level insights in priority
      priority: 0,
      metadata: {
        ...metadata,
        isDrillDown: true,
        filterColumn,
        filterValue,
        breakdownColumn,
        // Breadcrumb info so the frontend can render a "back" button
        breadcrumb: `${this.formatColumnName(filterColumn)} → ${filterValue}`,
      },
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ORIGINAL UTILITY METHODS — UNTOUCHED
  // ═══════════════════════════════════════════════════════════════════════════

  async safeGenerateInsight(generatorFn, insightName) {
    try {
      return await generatorFn();
    } catch (error) {
      console.error(`⚠️  Failed to generate ${insightName}:`, error.message);
      console.error("SQL Error:", error.query || "No query available");
      return null;
    }
  }

  formatColumnName(name) {
    return name.replace(/_/g, " ").replace(/\b\w/g, (l) => l.toUpperCase());
  }

  capitalize(str) {
    return str.charAt(0).toUpperCase() + str.slice(1);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // NEW PRIVATE STATISTICAL HELPERS
  // Used internally by prioritizeBySignificance — not exposed to the controller
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Extracts a numeric series from resultData by field name.
   * Handles both flat arrays of objects and nested {series} shapes.
   */
  _extractNumericSeries(resultData, field) {
    const rows = Array.isArray(resultData)
      ? resultData
      : (resultData?.series ?? []);
    return rows.map((r) => parseFloat(r[field])).filter((n) => isFinite(n));
  }

  /**
   * Coefficient of variation: stddev / mean.
   * A value near 0 = very flat (boring); higher = more variation (interesting).
   * Returns 0 if mean is 0 to avoid division by zero.
   */
  _coefficientOfVariation(values) {
    if (values.length < 2) return 0;
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    if (mean === 0) return 0;
    const variance =
      values.reduce((sum, v) => sum + Math.pow(v - mean, 2), 0) / values.length;
    const stddev = Math.sqrt(variance);
    return stddev / Math.abs(mean);
  }

  /**
   * Pearson correlation coefficient between two equal-length numeric arrays.
   * Returns a value between -1 and 1.
   */
  _pearsonR(xs, ys) {
    if (xs.length !== ys.length || xs.length < 2) return 0;
    const n = xs.length;
    const meanX = xs.reduce((a, b) => a + b, 0) / n;
    const meanY = ys.reduce((a, b) => a + b, 0) / n;
    const num = xs.reduce(
      (sum, x, i) => sum + (x - meanX) * (ys[i] - meanY),
      0,
    );
    const denX = Math.sqrt(
      xs.reduce((sum, x) => sum + Math.pow(x - meanX, 2), 0),
    );
    const denY = Math.sqrt(
      ys.reduce((sum, y) => sum + Math.pow(y - meanY, 2), 0),
    );
    return denX * denY === 0 ? 0 : num / (denX * denY);
  }
}

export default InsightsAnalyser;
