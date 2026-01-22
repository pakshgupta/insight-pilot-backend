class SimpleQueryMatcher {
  constructor() {
    this.patterns = [
      {
        regex: /^(total|sum)\s+(\w+)/i,
        type: "aggregation",
        agg: "SUM",
      },
      {
        regex: /^(average|avg|mean)\s+(\w+)/i,
        type: "aggregation",
        agg: "AVG",
      },
      {
        regex: /^(count|number of)\s+(\w+)/i,
        type: "aggregation",
        agg: "COUNT",
      },
      {
        regex: /^(min|minimum)\s+(\w+)/i,
        type: "aggregation",
        agg: "MIN",
      },
      {
        regex: /^(max|maximum)\s+(\w+)/i,
        type: "aggregation",
        agg: "MAX",
      },
    ];
  }

  async match(query, metadata) {
    for (const pattern of this.patterns) {
      const match = query.match(pattern.regex);
      if (match) {
        const columnName = match[2];
        const column = this.findColumn(columnName, metadata);

        if (column) {
          return await this.executeSimpleQuery(
            pattern.agg,
            column,
            metadata.table_name,
          );
        }
      }
    }
    return null;
  }

  findColumn(name, metadata) {
    const columns = JSON.parse(metadata.columns || "[]");
    return columns.find(
      (c) =>
        c.originalName.toLowerCase().includes(name.toLowerCase()) ||
        c.sqlName.includes(name.toLowerCase()),
    );
  }

  async executeSimpleQuery(agg, column, tableName) {
    const sql = `SELECT ${agg}(${column.sqlName}) as result FROM ${tableName}`;
    const result = await pool.query(sql);

    return {
      success: true,
      fast_path: true,
      sql,
      data: result.rows,
      chart: {
        type: "metric",
        value: result.rows[0].result,
      },
    };
  }
}

export default SimpleQueryMatcher;
