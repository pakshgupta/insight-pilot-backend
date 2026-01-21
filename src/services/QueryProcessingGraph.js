// services/QueryProcessingGraph.js
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { END, StateGraph } from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";
import { pool } from "../config/dbConfig.js";

// ═══════════════════════════════════════════════════════════════════════════
// STATE DEFINITION
// ═══════════════════════════════════════════════════════════════════════════

const GraphState = {
  // Input
  userQuery: null,
  datasetId: null,
  userId: null,

  // Metadata (loaded once)
  datasetMetadata: null,

  // Processing stages
  intent: null, // { type, confidence, parameters }
  queryPlan: null, // { sql, reasoning, chartType }
  executionResult: null, // { rows, executionTime, error }
  explanation: null, // Natural language summary

  // Output
  finalResponse: null,

  // Error handling
  error: null,
  retryCount: 0,
};

// ═══════════════════════════════════════════════════════════════════════════
// LANGGRAPH WORKFLOW
// ═══════════════════════════════════════════════════════════════════════════

class QueryProcessingGraph {
  constructor() {
    this.llm = new ChatOpenAI({
      modelName: "gpt-4o",
      temperature: 0,
      openAIApiKey: process.env.OPENAI_API_KEY,
    });

    this.workflow = this.buildGraph();
  }

  buildGraph() {
    const graph = new StateGraph({
      channels: GraphState,
    });

    // Define nodes
    graph.addNode("loadMetadata", this.loadMetadata.bind(this));
    graph.addNode("classifyIntent", this.classifyIntent.bind(this));
    graph.addNode("validateIntent", this.validateIntent.bind(this));
    graph.addNode("generateQueryPlan", this.generateQueryPlan.bind(this));
    graph.addNode("executeSql", this.executeSql.bind(this));
    graph.addNode("generateExplanation", this.generateExplanation.bind(this));
    graph.addNode("handleError", this.handleError.bind(this));

    // Define edges
    graph.addEdge("loadMetadata", "classifyIntent");
    graph.addEdge("classifyIntent", "validateIntent");

    // Conditional edge: valid intent → generate plan, invalid → error
    graph.addConditionalEdges("validateIntent", this.shouldProceed.bind(this), {
      proceed: "generateQueryPlan",
      error: "handleError",
    });

    graph.addEdge("generateQueryPlan", "executeSql");

    // Conditional edge: successful execution → explain, error → retry or fail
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

    // Set entry point
    graph.setEntryPoint("loadMetadata");

    return graph.compile();
  }

  // ═════════════════════════════════════════════════════════════════════════
  // NODE IMPLEMENTATIONS
  // ═════════════════════════════════════════════════════════════════════════

  /**
   * NODE 1: Load Dataset Metadata
   */
  async loadMetadata(state) {
    console.log("📊 Loading dataset metadata...");

    try {
      const result = await pool.query(
        `SELECT * FROM dataset_metadata_view WHERE id = $1`,
        [state.datasetId],
      );

      if (result.rows.length === 0) {
        throw new Error("Dataset not found");
      }

      const metadata = result.rows[0];

      return {
        ...state,
        datasetMetadata: metadata,
      };
    } catch (error) {
      return {
        ...state,
        error: `Failed to load metadata: ${error.message}`,
      };
    }
  }

  /**
   * NODE 2: Classify User Intent
   */
  async classifyIntent(state) {
    console.log("🎯 Classifying user intent...");

    const { userQuery, datasetMetadata } = state;

    const systemPrompt = `You are an intent classifier for a business analytics system.

Dataset Context:
- Type: ${datasetMetadata.dataset_type}
- Primary Metric: ${datasetMetadata.primary_metric}
- Time Column: ${datasetMetadata.time_column}
- Available Dimensions: ${
      datasetMetadata.columns ||
      "[]"
        .filter((c) => c.dataType === "CATEGORY")
        .map((c) => c.sqlName)
        .join(", ")
    }

Classify the user's query into ONE of these intent types:

1. **TIME_SERIES**: Trend analysis over time (e.g., "show revenue over last 7 days")
2. **TOP_N**: Ranking/leaderboard queries (e.g., "top 10 products by sales")
3. **COMPARISON**: Period-over-period or segment comparison (e.g., "this month vs last month")
4. **AGGREGATION**: Simple total/average (e.g., "what's total revenue?")
5. **BREAKDOWN**: Group by dimension (e.g., "revenue by category")
6. **FILTER**: Specific subset (e.g., "sales in North region")
7. **ANOMALY**: Detect unusual patterns (future feature)
8. **UNCLEAR**: Cannot determine intent

Extract parameters:
- timeRange: e.g., "last 7 days", "this month", "2024-Q1"
- dimension: column to group by
- metric: column to aggregate
- limit: number for top N queries
- filters: any WHERE conditions

Return ONLY valid JSON:
{
  "type": "TIME_SERIES",
  "confidence": 0.95,
  "parameters": {
    "timeRange": "last 7 days",
    "metric": "revenue",
    "granularity": "day"
  },
  "reasoning": "User wants to see daily revenue trend"
}`;

    try {
      const response = await this.llm.invoke([
        new SystemMessage(systemPrompt),
        new HumanMessage(userQuery),
      ]);
      console.log("Intent classification response:", response.content);
      let raw = response.content;

      // 🔑 REMOVE MARKDOWN
      raw = raw
        .replace(/```json\s*/gi, "")
        .replace(/```/g, "")
        .trim();
      const intent = JSON.parse(raw);
      console.log("Classified Intent:", intent);
      return {
        ...state,
        intent,
      };
    } catch (error) {
      return {
        ...state,
        intent: {
          type: "UNCLEAR",
          confidence: 0,
          parameters: {},
          reasoning: "Failed to parse intent",
        },
      };
    }
  }

  /**
   * NODE 3: Validate Intent
   */
  async validateIntent(state) {
    console.log("✅ Validating intent...");

    const { intent, datasetMetadata } = state;
    console.log(("intent", intent));
    console.log(("confidence", intent.confidence));
    console.log("type of confidence", typeof intent.confidence);
    // Check confidence threshold
    if (intent.confidence < 0.6) {
      return {
        ...state,
        error:
          "Low confidence in understanding your question. Could you rephrase?",
      };
    }

    // Validate required columns exist
    const columns = datasetMetadata.columns || "[]";
    const columnNames = columns.map((c) => c.sqlName);

    if (
      intent.parameters.metric &&
      !columnNames.includes(intent.parameters.metric)
    ) {
      return {
        ...state,
        error: `Column '${intent.parameters.metric}' not found in dataset`,
      };
    }

    if (
      intent.parameters.dimension &&
      !columnNames.includes(intent.parameters.dimension)
    ) {
      return {
        ...state,
        error: `Column '${intent.parameters.dimension}' not found in dataset`,
      };
    }

    // Validate time-based queries have time column
    if (["TIME_SERIES", "COMPARISON"].includes(intent.type)) {
      if (!datasetMetadata.time_column) {
        return {
          ...state,
          error: "This dataset has no time column for trend analysis",
        };
      }
    }

    return state;
  }

  /**
   * NODE 4: Generate SQL Query Plan
   */
  async generateQueryPlan(state) {
    console.log("🔨 Generating SQL query plan...");

    const { userQuery, datasetMetadata, intent } = state;

    const columns = datasetMetadata.columns || "[]";
    const columnReference = columns
      .map(
        (c) =>
          `- ${c.sqlName} (${c.sqlType}) - ${c.semanticRole} - Samples: ${c.sampleValues?.slice(0, 2).join(", ")}`,
      )
      .join("\n");

    const systemPrompt = `You are a PostgreSQL query generator for InsightPilot analytics platform.

Dataset: ${datasetMetadata.table_name}
Type: ${datasetMetadata.dataset_type}
Rows: ${datasetMetadata.row_count?.toLocaleString()}

Columns:
${columnReference}

Primary Metric: ${datasetMetadata.primary_metric}
Time Column: ${datasetMetadata.time_column}

User Intent: ${intent.type}
Parameters: ${JSON.stringify(intent.parameters)}

CRITICAL RULES:
1. Use EXACT column names from the list above (snake_case)
2. Table name is EXACTLY: ${datasetMetadata.table_name}
3. For dates: Use DATE_TRUNC('day'|'week'|'month', ${datasetMetadata.time_column})
4. For monetary values: Use SUM() aggregation
5. For "last N days": WHERE ${datasetMetadata.time_column} >= CURRENT_DATE - INTERVAL 'N days'
6. For "this month": WHERE DATE_TRUNC('month', ${datasetMetadata.time_column}) = DATE_TRUNC('month', CURRENT_DATE)
7. Always add LIMIT clause if not present (max 1000)
8. Return ONLY valid PostgreSQL syntax

Also suggest the best chart type:
- TIME_SERIES intent → "line" chart
- TOP_N intent → "bar" chart  
- BREAKDOWN intent → "pie" or "bar" chart
- AGGREGATION intent → "metric" (single number)

Return ONLY valid JSON:
{
  "sql": "SELECT DATE_TRUNC('day', order_date) as date, SUM(revenue) as total FROM ${datasetMetadata.table_name} WHERE order_date >= CURRENT_DATE - INTERVAL '7 days' GROUP BY date ORDER BY date LIMIT 1000",
  "chartType": "line",
  "reasoning": "Time series query requires line chart to show trend"
}`;

    try {
      const response = await this.llm.invoke([
        new SystemMessage(systemPrompt),
        new HumanMessage(userQuery),
      ]);

      let content = response.content.trim();

      // Clean up markdown artifacts
      content = content.replace(/```json\n?/g, "").replace(/```\n?/g, "");

      const queryPlan = JSON.parse(content);

      // Validate SQL doesn't contain dangerous operations
      this.validateSQL(queryPlan.sql, datasetMetadata.table_name);

      return {
        ...state,
        queryPlan,
        retryCount: 0, // Reset retry count on success
      };
    } catch (error) {
      console.error("Query generation error:", error);

      return {
        ...state,
        error: `Failed to generate query: ${error.message}`,
      };
    }
  }

  /**
   * NODE 5: Execute SQL Query
   */
  async executeSql(state) {
    console.log("⚡ Executing SQL query...");

    const { queryPlan } = state;
    const startTime = Date.now();

    try {
      // Set query timeout to 30 seconds
      const result = await pool.query({
        text: queryPlan.sql,
        rowMode: "array",
      });

      const executionTime = Date.now() - startTime;

      return {
        ...state,
        executionResult: {
          rows: result.rows,
          rowCount: result.rowCount,
          executionTime,
          error: null,
        },
      };
    } catch (error) {
      console.error("SQL execution error:", error);

      return {
        ...state,
        executionResult: {
          rows: [],
          rowCount: 0,
          executionTime: Date.now() - startTime,
          error: error.message,
        },
      };
    }
  }

  /**
   * NODE 6: Generate Natural Language Explanation
   */
  async generateExplanation(state) {
    console.log("📝 Generating explanation...");

    const { userQuery, executionResult, queryPlan, intent } = state;

    if (!executionResult.rows || executionResult.rows.length === 0) {
      return {
        ...state,
        explanation: "No data found matching your query criteria.",
        finalResponse: this.buildFinalResponse(
          state,
          "No data found matching your query criteria.",
        ),
      };
    }

    const systemPrompt = `You are a business analyst explaining query results.

User asked: "${userQuery}"

Query returned ${executionResult.rowCount} rows in ${executionResult.executionTime}ms.

Sample results (first 5 rows):
${JSON.stringify(executionResult.rows.slice(0, 5), null, 2)}

Generate a clear, concise summary:
1. Answer the user's question directly
2. Highlight key insights (trends, top performers, comparisons)
3. Mention any notable patterns
4. Keep it under 3 sentences for simple queries

Return plain text (no markdown, no asterisks).`;

    try {
      const response = await this.llm.invoke([
        new SystemMessage(systemPrompt),
        new HumanMessage("Explain these results."),
      ]);

      const explanation = response.content.trim();

      return {
        ...state,
        explanation,
        finalResponse: this.buildFinalResponse(state, explanation),
      };
    } catch (error) {
      const fallbackExplanation = `Found ${executionResult.rowCount} results for your query.`;

      return {
        ...state,
        explanation: fallbackExplanation,
        finalResponse: this.buildFinalResponse(state, fallbackExplanation),
      };
    }
  }

  /**
   * NODE 7: Handle Errors
   */
  async handleError(state) {
    console.log("❌ Handling error...");

    return {
      ...state,
      finalResponse: {
        success: false,
        error: state.error || "An unexpected error occurred",
        suggestion: this.getSuggestion(state),
      },
    };
  }

  // ═════════════════════════════════════════════════════════════════════════
  // CONDITIONAL EDGE FUNCTIONS
  // ═════════════════════════════════════════════════════════════════════════

  shouldProceed(state) {
    return state.error ? "error" : "proceed";
  }

  handleExecutionResult(state) {
    const { executionResult, retryCount } = state;

    // If execution succeeded
    if (!executionResult.error) {
      return "success";
    }

    // If failed and can retry (max 1 retry)
    if (retryCount < 1) {
      console.log("🔄 Retrying query generation...");
      return "retry";
    }

    // Max retries exceeded
    return "error";
  }

  // ═════════════════════════════════════════════════════════════════════════
  // HELPER METHODS
  // ═════════════════════════════════════════════════════════════════════════

  validateSQL(sql, tableName) {
    // Check for dangerous operations
    const dangerousPatterns = [
      /\bDROP\b/i,
      /\bDELETE\b/i,
      /\bTRUNCATE\b/i,
      /\bINSERT\b/i,
      /\bUPDATE\b/i,
      /\bALTER\b/i,
      /\bCREATE\b/i,
    ];

    for (const pattern of dangerousPatterns) {
      if (pattern.test(sql)) {
        throw new Error("Query contains forbidden operations");
      }
    }

    // Ensure query references correct table
    if (!sql.includes(tableName)) {
      throw new Error("Query must reference the dataset table");
    }

    // Ensure there's a LIMIT clause
    if (!sql.toUpperCase().includes("LIMIT")) {
      throw new Error("Query must include a LIMIT clause");
    }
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
      data: this.formatResults(executionResult.rows),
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
    };
  }

  formatResults(rows) {
    // Convert array format to object format
    // Assumes first row contains column names
    if (!rows || rows.length === 0) return [];

    // For now, return as-is. You can enhance this based on your needs
    return rows;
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

  getSuggestion(state) {
    if (state.intent?.type === "UNCLEAR") {
      return 'Try asking more specific questions like "Show revenue for last 7 days" or "Top 10 products by sales"';
    }

    if (state.executionResult?.error) {
      return "There was an error executing the query. Please try rephrasing your question.";
    }

    return "Please try rephrasing your question or contact support if the issue persists.";
  }

  // ═════════════════════════════════════════════════════════════════════════
  // PUBLIC API
  // ═════════════════════════════════════════════════════════════════════════

  async processQuery(userQuery, datasetId, userId) {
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
    };

    try {
      const result = await this.workflow.invoke(initialState);

      // Log query history
      await this.logQueryHistory(result);

      return result.finalResponse;
    } catch (error) {
      console.error("Graph execution error:", error);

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
         (dataset_id, user_id, natural_language_query, generated_sql, 
          execution_status, execution_time_ms, rows_returned, error_message, chart_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          state.datasetId,
          state.userId,
          state.userQuery,
          state.queryPlan.sql,
          state.executionResult.error ? "error" : "success",
          state.executionResult.executionTime,
          state.executionResult.rowCount,
          state.executionResult.error,
          state.queryPlan.chartType,
        ],
      );
    } catch (error) {
      console.error("Failed to log query history:", error);
    }
  }
}

export default QueryProcessingGraph;
