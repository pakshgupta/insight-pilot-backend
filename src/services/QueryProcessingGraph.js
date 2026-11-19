// services/QueryProcessingGraph.js - ENHANCED WITH FLOW TRACKING

import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { END, StateGraph } from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";
import { pool } from "../config/dbConfig.js";
import { formatDay, getDateRange } from "../utils/dateRange.js";
import SafeSqlExecutor from "./SafeSqlExecutor.js";

// How many times a failing SQL query is sent back to the LLM to fix.
const MAX_SQL_RETRIES = 1;

class QueryProcessingGraph {
  constructor() {
    this.llm = new ChatOpenAI({
      modelName: "gpt-4o",
      temperature: 0,
      openAIApiKey: process.env.OPENAI_API_KEY,
    });

    this.sqlExecutor = new SafeSqlExecutor();

    this.workflow = this.buildGraph();

    // ✨ NEW: Track execution flow
    this.executionFlow = [];
  }

  normalizeQuery(query) {
    return query
      .toLowerCase()
      .trim()
      .replace(/[^\w\s]/g, "")
      .replace(/\s+/g, " ")
      .replace(/\b(show|me|please|can|you|give|find|display)\b/g, "")
      .replace(/\bwhat is\b/g, "")
      .replace(/\baverage\b/g, "avg")
      .replace(/\s+/g, " ")
      .trim();
  }

  buildGraph() {
    const graph = new StateGraph({
      channels: {
        userQuery: null,
        datasetId: null,
        userId: null,
        datasetMetadata: null,
        intent: null,
        queryPlan: null,
        executionResult: null,
        explanation: null,
        finalResponse: null,
        error: null,
        retryCount: 0,
        // ✨ NEW: Add execution flow to state
        executionFlow: [],
      },
    });

    graph.addNode("loadMetadata", this.loadMetadata.bind(this));
    graph.addNode("classifyIntent", this.classifyIntent.bind(this));
    graph.addNode("validateIntent", this.validateIntent.bind(this));
    graph.addNode("generateQueryPlan", this.generateQueryPlan.bind(this));
    graph.addNode("executeSql", this.executeSql.bind(this));
    graph.addNode("generateExplanation", this.generateExplanation.bind(this));
    graph.addNode("handleError", this.handleError.bind(this));

    graph.addConditionalEdges("loadMetadata", this.routeOnError, {
      next: "classifyIntent",
      error: "handleError",
    });
    graph.addEdge("classifyIntent", "validateIntent");
    graph.addConditionalEdges("validateIntent", this.shouldProceed.bind(this), {
      proceed: "generateQueryPlan",
      error: "handleError",
    });
    // A failed plan (bad JSON, LLM error) has no SQL to run.
    graph.addConditionalEdges("generateQueryPlan", this.routeOnError, {
      next: "executeSql",
      error: "handleError",
    });
    graph.addConditionalEdges(
      "executeSql",
      this.handleExecutionResult.bind(this),
      {
        success: "generateExplanation",
        retry: "generateQueryPlan",
        error: "handleError",
      },
    );
    graph.addEdge("generateExplanation", END);
    graph.addEdge("handleError", END);
    graph.setEntryPoint("loadMetadata");

    return graph.compile();
  }

  // ═════════════════════════════════════════════════════════════════════════
  // FLOW TRACKING HELPER
  // ═════════════════════════════════════════════════════════════════════════

  /**
   * Track node execution with details
   */
  trackNode(state, nodeName, status, details = {}) {
    const flowStep = {
      id: `${nodeName}-${Date.now()}`,
      nodeName,
      status, // 'start', 'success', 'error', 'decision'
      timestamp: new Date().toISOString(),
      details,
    };

    // Update state's execution flow
    const updatedFlow = [...(state.executionFlow || []), flowStep];

    return {
      ...state,
      executionFlow: updatedFlow,
    };
  }

  // ═════════════════════════════════════════════════════════════════════════
  // NODES (Enhanced with tracking)
  // ═════════════════════════════════════════════════════════════════════════

  async loadMetadata(state) {
    console.log("📊 Loading dataset metadata...");

    // Track start
    state = this.trackNode(state, "loadMetadata", "start", {
      datasetId: state.datasetId,
    });

    try {
      const result = await pool.query(
        `SELECT * FROM dataset_metadata_view WHERE id = $1`,
        [state.datasetId],
      );

      if (result.rows.length === 0) {
        throw new Error("Dataset not found");
      }

      const metadata = result.rows[0];

      // Parse columns
      let parsedColumns = [];
      if (typeof metadata.columns === "string") {
        parsedColumns = JSON.parse(metadata.columns);
      } else if (Array.isArray(metadata.columns)) {
        parsedColumns = metadata.columns;
      }

      // Track success
      return this.trackNode(
        {
          ...state,
          datasetMetadata: {
            ...metadata,
            columns: parsedColumns,
          },
        },
        "loadMetadata",
        "success",
        {
          datasetName: metadata.name,
          rowCount: metadata.row_count,
          columnCount: parsedColumns.length,
          primaryMetric: metadata.primary_metric,
          timeColumn: metadata.time_column,
        },
      );
    } catch (error) {
      console.error("❌ Load metadata error:", error);
      return this.trackNode(
        {
          ...state,
          error: `Failed to load metadata: ${error.message}`,
        },
        "loadMetadata",
        "error",
        { errorMessage: error.message },
      );
    }
  }

  async classifyIntent(state) {
    console.log("🎯 Classifying user intent...");

    state = this.trackNode(state, "classifyIntent", "start", {
      query: state.userQuery,
    });

    const { userQuery, datasetMetadata } = state;

    const categoryColumns =
      datasetMetadata.columns
        ?.filter((c) => c.dataType === "CATEGORY")
        .map((c) => c.sqlName)
        .join(", ") || "none";

    const systemPrompt = `You are an intent classifier for a business analytics system.

Dataset Context:
- Type: ${datasetMetadata.dataset_type || "general"}
- Primary Metric: ${datasetMetadata.primary_metric || "not specified"}
- Time Column: ${datasetMetadata.time_column || "not specified"}
- Available Dimensions: ${categoryColumns}

Classify the user's query into ONE of these intent types:
1. **TIME_SERIES**: Trend analysis over time
2. **TOP_N**: Ranking/leaderboard queries
3. **COMPARISON**: Period-over-period comparison
4. **AGGREGATION**: Simple total/average
5. **BREAKDOWN**: Group by dimension
6. **FILTER**: Specific subset
7. **UNCLEAR**: Cannot determine intent

Return ONLY valid JSON (no markdown):
{
  "type": "TIME_SERIES",
  "confidence": 0.95,
  "parameters": {
    "timeRange": "last 7 days",
    "metric": "${datasetMetadata.primary_metric || "value"}",
    "granularity": "day"
  },
  "reasoning": "User wants daily trend"
}`;

    try {
      const response = await this.llm.invoke([
        new SystemMessage(systemPrompt),
        new HumanMessage(userQuery),
      ]);

      let content = response.content
        .trim()
        .replace(/```json\s*/gi, "")
        .replace(/```/g, "");

      const intent = JSON.parse(content);
      intent.confidence = parseFloat(intent.confidence) || 0;

      console.log(`✅ Intent: ${intent.type} (${intent.confidence})`);

      return this.trackNode({ ...state, intent }, "classifyIntent", "success", {
        intentType: intent.type,
        confidence: intent.confidence,
        parameters: intent.parameters,
      });
    } catch (error) {
      console.error("❌ Intent error:", error);
      return this.trackNode(
        {
          ...state,
          intent: {
            type: "AGGREGATION",
            confidence: 0.5,
            parameters: {
              metric: datasetMetadata.primary_metric || "value",
            },
            reasoning: "Fallback to aggregation",
          },
        },
        "classifyIntent",
        "error",
        { errorMessage: error.message, fallback: true },
      );
    }
  }

  async validateIntent(state) {
    console.log("✅ Validating intent...");

    state = this.trackNode(state, "validateIntent", "start", {
      intentType: state.intent.type,
      confidence: state.intent.confidence,
    });

    const { intent, datasetMetadata } = state;

    if (intent.confidence < 0.4) {
      return this.trackNode(
        {
          ...state,
          error:
            "Low confidence. Try: 'Show total revenue' or 'Top 10 products'",
        },
        "validateIntent",
        "error",
        { reason: "Low confidence", threshold: 0.4 },
      );
    }

    const columns = datasetMetadata.columns || [];
    const columnNames = columns.map((c) => c.sqlName);

    const metricToUse =
      intent.parameters.metric || datasetMetadata.primary_metric;

    if (metricToUse && !columnNames.includes(metricToUse)) {
      const numericCol = columns.find((c) => c.dataType === "NUMBER");
      if (numericCol) {
        console.log(`⚠️ Using fallback metric: ${numericCol.sqlName}`);
        intent.parameters.metric = numericCol.sqlName;
      } else {
        return this.trackNode(
          {
            ...state,
            error: `No numeric column found`,
          },
          "validateIntent",
          "error",
          { reason: "No valid metric column" },
        );
      }
    } else {
      intent.parameters.metric = metricToUse;
    }

    if (["TIME_SERIES", "COMPARISON"].includes(intent.type)) {
      if (!datasetMetadata.time_column) {
        return this.trackNode(
          {
            ...state,
            error: "No date column found",
          },
          "validateIntent",
          "error",
          { reason: "Missing time column for time-based query" },
        );
      }
    }

    console.log("✅ Validation passed");
    return this.trackNode(state, "validateIntent", "success", {
      validatedMetric: intent.parameters.metric,
      validatedDimension: intent.parameters.dimension,
    });
  }

  async generateQueryPlan(state) {
    console.log("🔨 Generating SQL...");

    state = this.trackNode(state, "generateQueryPlan", "start", {
      intentType: state.intent.type,
    });

    const { userQuery, datasetMetadata, intent } = state;
    const previousFailure =
      state.retryCount > 0 && state.queryPlan && state.executionResult?.error
        ? `

PREVIOUS ATTEMPT FAILED - write a corrected query.
SQL: ${state.queryPlan.sql}
Error: ${state.executionResult.error}`
        : "";

    // Uploaded data is usually historical: anchor "last 7 days" etc. to the
    // newest date in the data, or the query filters everything out.
    const range = getDateRange(datasetMetadata);
    const dateContext = range
      ? `
Data covers ${range.min} to ${range.max} (column ${range.column}).
Interpret relative time ranges ("last 7 days", "this month", "last year") relative
to DATE '${range.max}', the latest date in the data. Never use CURRENT_DATE or NOW().
`
      : "";

    const columns = datasetMetadata.columns || [];
    const columnReference = columns
      .map(
        (c) => `- ${c.sqlName} (${c.sqlType}) - ${c.semanticRole || "general"}`,
      )
      .join("\n");

    const systemPrompt = `You are a PostgreSQL query generator.

Dataset: ${datasetMetadata.table_name}
Rows: ${datasetMetadata.row_count?.toLocaleString()}

Columns:
${columnReference}

Primary Metric: ${datasetMetadata.primary_metric}
Time Column: ${datasetMetadata.time_column}
${dateContext}
User Intent: ${intent.type}
Parameters: ${JSON.stringify(intent.parameters)}

RULES:
1. Use EXACT column names (snake_case)
2. Table: ${datasetMetadata.table_name}
3. Always add LIMIT 1000
4. For dates: DATE_TRUNC('day', ${datasetMetadata.time_column || "date_col"})
5. A single read-only SELECT statement on ${datasetMetadata.table_name} only

Chart types:
- TIME_SERIES → "line"
- TOP_N → "bar"
- AGGREGATION → "metric"

Return JSON (no markdown):
{
  "sql": "SELECT ...",
  "chartType": "line",
  "reasoning": "..."
}${previousFailure}`;

    try {
      const response = await this.llm.invoke([
        new SystemMessage(systemPrompt),
        new HumanMessage(userQuery),
      ]);

      let content = response.content
        .trim()
        .replace(/```json\s*/gi, "")
        .replace(/```/g, "");

      const queryPlan = JSON.parse(content);
      if (typeof queryPlan.sql !== "string" || !queryPlan.sql.trim()) {
        throw new Error("Model did not return any SQL");
      }

      console.log(`✅ SQL generated`);

      return this.trackNode(
        { ...state, queryPlan },
        "generateQueryPlan",
        "success",
        {
          sqlPreview: queryPlan.sql.substring(0, 100) + "...",
          chartType: queryPlan.chartType,
        },
      );
    } catch (error) {
      console.error("❌ SQL generation error:", error);
      return this.trackNode(
        {
          ...state,
          error: `Failed to generate query: ${error.message}`,
        },
        "generateQueryPlan",
        "error",
        { errorMessage: error.message },
      );
    }
  }

  async executeSql(state) {
    console.log("⚡ Executing SQL...");

    state = this.trackNode(state, "executeSql", "start", {
      sql: state.queryPlan.sql.substring(0, 100) + "...",
    });

    const { queryPlan, datasetMetadata } = state;
    const startTime = Date.now();

    try {
      // Validation lives here (not in generateQueryPlan) so a rejected query
      // gets the same one retry, with the reason, as a query that fails in SQL.
      this.validateSQL(queryPlan.sql, datasetMetadata.table_name);
      const result = await this.sqlExecutor.execute(
        queryPlan.sql,
        datasetMetadata.table_name,
      );

      const executionTime = Date.now() - startTime;

      console.log(`✅ Query OK (${executionTime}ms, ${result.rowCount} rows)`);

      return this.trackNode(
        {
          ...state,
          executionResult: {
            rows: result.rows,
            rowCount: result.rowCount,
            executionTime,
            error: null,
          },
        },
        "executeSql",
        "success",
        {
          rowCount: result.rowCount,
          executionTime,
        },
      );
    } catch (error) {
      console.error("❌ SQL error:", error.message);

      return this.trackNode(
        {
          ...state,
          retryCount: (state.retryCount || 0) + 1,
          executionResult: {
            rows: [],
            rowCount: 0,
            executionTime: Date.now() - startTime,
            error: error.message,
          },
        },
        "executeSql",
        "error",
        { errorMessage: error.message },
      );
    }
  }

  async generateExplanation(state) {
    console.log("📝 Generating explanation...");

    state = this.trackNode(state, "generateExplanation", "start", {
      rowCount: state.executionResult.rowCount,
    });

    const { userQuery, executionResult } = state;

    if (!executionResult.rows || executionResult.rows.length === 0) {
      const range = getDateRange(state.datasetMetadata);
      const noData = range
        ? `No data found matching your query. This dataset covers ${formatDay(range.minDate)} to ${formatDay(range.maxDate)}, so try a period inside that range.`
        : "No data found matching your query.";
      return this.trackNode(
        {
          ...state,
          explanation: noData,
          finalResponse: this.buildFinalResponse(state, noData),
        },
        "generateExplanation",
        "success",
        { noData: true },
      );
    }

    const systemPrompt = `You are a business analyst.

User asked: "${userQuery}"

Results (${executionResult.rowCount} rows in ${executionResult.executionTime}ms):
${JSON.stringify(executionResult.rows.slice(0, 5), null, 2)}

Provide a 1. Answer the user's question directly
2. Highlight key insights (trends, top performers, comparisons)
3. Mention any notable patterns
4. Keep it under 3 sentences for simple queries
No markdown.`;

    try {
      const response = await this.llm.invoke([
        new SystemMessage(systemPrompt),
        new HumanMessage("Explain these results."),
      ]);

      const explanation = response.content.trim();

      console.log(`✅ Explanation ready`);

      return this.trackNode(
        {
          ...state,
          explanation,
          finalResponse: this.buildFinalResponse(state, explanation),
        },
        "generateExplanation",
        "success",
        { explanationLength: explanation.length },
      );
    } catch (error) {
      const fallback = `Found ${executionResult.rowCount} results.`;
      return this.trackNode(
        {
          ...state,
          explanation: fallback,
          finalResponse: this.buildFinalResponse(state, fallback),
        },
        "generateExplanation",
        "error",
        { errorMessage: error.message, fallback: true },
      );
    }
  }

  async handleError(state) {
    console.log("❌ Error:", state.error);

    return this.trackNode(
      {
        ...state,
        finalResponse: {
          success: false,
          error:
            state.error ||
            (state.executionResult?.error
              ? `Query failed: ${state.executionResult.error}`
              : "An error occurred"),
          suggestion: this.getSuggestion(state),
          executionFlow: state.executionFlow, // ✨ Include flow in error response
        },
      },
      "handleError",
      "error",
      { finalError: state.error },
    );
  }

  // ═════════════════════════════════════════════════════════════════════════
  // HELPERS
  // ═════════════════════════════════════════════════════════════════════════

  routeOnError(state) {
    return state.error ? "error" : "next";
  }

  shouldProceed(state) {
    const decision = state.error ? "error" : "proceed";

    // Track decision
    state.executionFlow.push({
      id: `decision-${Date.now()}`,
      nodeName: "validateIntent",
      status: "decision",
      timestamp: new Date().toISOString(),
      details: { decision, hasError: !!state.error },
    });

    return decision;
  }

  handleExecutionResult(state) {
    let decision;
    if (!state.executionResult.error) {
      decision = "success";
    } else if (state.retryCount <= MAX_SQL_RETRIES) {
      decision = "retry";
    } else {
      decision = "error";
    }

    // Track decision
    state.executionFlow.push({
      id: `decision-${Date.now()}`,
      nodeName: "executeSql",
      status: "decision",
      timestamp: new Date().toISOString(),
      details: { decision, retryCount: state.retryCount },
    });

    return decision;
  }

  // Cheap shape checks; SafeSqlExecutor does the actual safety enforcement.
  validateSQL(sql, tableName) {
    if (!sql.includes(tableName))
      throw new Error("Query must reference dataset table");
    if (!sql.toUpperCase().includes("LIMIT"))
      throw new Error("Query must include LIMIT");
  }

  buildFinalResponse(state, explanation) {
    const { queryPlan, executionResult, intent } = state;

    return {
      success: true,
      query: state.userQuery,
      intent: {
        type: intent.type,
        confidence: intent.confidence,
      },
      sql: queryPlan.sql,
      data: executionResult.rows,
      chart: {
        type: queryPlan.chartType,
        config: this.generateChartConfig(
          queryPlan.chartType,
          executionResult.rows,
        ),
      },
      summary: explanation,
      executionTime: executionResult.executionTime,
      rowCount: executionResult.rowCount,
      // ✨ NEW: Include execution flow
      executionFlow: state.executionFlow,
    };
  }

  getSuggestion(state) {
    if (state.intent?.type === "UNCLEAR") {
      return 'Try: "Show revenue for last 7 days" or "Top 10 products"';
    }
    return "Please rephrase your question.";
  }

  async processQuery(userQuery, datasetId, userId) {
    console.log(`\n🚀 Query: "${userQuery}"`);

    const initialState = {
      userQuery,
      datasetId,
      userId,
      datasetMetadata: null,
      intent: null,
      queryPlan: null,
      executionResult: null,
      explanation: null,
      finalResponse: null,
      error: null,
      retryCount: 0,
      executionFlow: [], // ✨ Initialize flow tracking
    };

    try {
      const result = await this.workflow.invoke(initialState);
      await this.logQueryHistory(result);
      console.log("✅ Complete\n");
      return result.finalResponse;
    } catch (error) {
      console.error("❌ Workflow error:", error);
      return {
        success: false,
        error: "Failed to process query",
        details: error.message,
      };
    }
  }

  async logQueryHistory(state) {
    if (!state.queryPlan || !state.executionResult) return;

    try {
      await pool.query(
        `INSERT INTO query_history 
(
  dataset_id,
  user_id,
  natural_language_query,
  normalized_query,
  generated_sql,
  execution_status,
  execution_time_ms,
  rows_returned,
  error_message,
  chart_type,
  summary
)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          state.datasetId,
          state.userId,
          state.userQuery,
          this.normalizeQuery(state.userQuery),
          state.queryPlan.sql,
          state.executionResult.error ? "error" : "success",
          state.executionResult.executionTime,
          state.executionResult.rowCount,
          state.executionResult.error,
          state.queryPlan.chartType,
          state.explanation || "",
        ],
      );
    } catch (error) {
      console.error("Failed to log query:", error);
    }
  }

  generateChartConfig(chartType, data) {
    // Generate basic HighCharts config
    // You'll expand this based on chart type

    return {
      // Placeholder - implement based on your frontend needs
      series: [
        {
          name: "Data",
          data: data,
        },
      ],
    };
  }
}

export default QueryProcessingGraph;
