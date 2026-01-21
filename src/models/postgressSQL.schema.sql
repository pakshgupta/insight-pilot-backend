-- ═══════════════════════════════════════════════════════════════════════════
-- INSIGHTPILOT DATABASE SCHEMA
-- Purpose: Store dataset metadata and enable efficient text-to-SQL operations
-- ═══════════════════════════════════════════════════════════════════════════

-- ───────────────────────────────────────────────────────────────────────────
-- 1. DATASETS TABLE
-- Stores information about uploaded CSVs/connected databases
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) UNIQUE NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);


CREATE TABLE datasets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,  -- Link to your user management system
  
  -- Basic metadata
  name VARCHAR(255) NOT NULL,
  table_name VARCHAR(255) NOT NULL UNIQUE,  -- Actual PostgreSQL table name
  dataset_type VARCHAR(50),  -- 'sales', 'marketing', 'customer', etc.
  row_count INTEGER NOT NULL,
  
  -- Upload tracking
  source_type VARCHAR(50) NOT NULL,  -- 'csv_upload', 'db_connection'
  original_filename VARCHAR(255),
  file_size_bytes BIGINT,
  
  -- Business context (from SchemaAnalyzer)
  primary_metric VARCHAR(255),  -- Main column to analyze
  time_column VARCHAR(255),     -- Main date column
  
  -- Status
  status VARCHAR(50) DEFAULT 'processing',  -- 'processing', 'ready', 'failed'
  error_message TEXT,
  
  -- Timestamps
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  last_queried_at TIMESTAMP,
  
  CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX idx_datasets_user_id ON datasets(user_id);
CREATE INDEX idx_datasets_status ON datasets(status);
CREATE INDEX idx_datasets_created_at ON datasets(created_at DESC);

-- ───────────────────────────────────────────────────────────────────────────
-- 2. DATASET_COLUMNS TABLE
-- Stores detailed metadata for each column (from SchemaAnalyzer output)
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE dataset_columns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset_id UUID NOT NULL,
  
  -- Column identification
  original_name VARCHAR(255) NOT NULL,
  sql_name VARCHAR(255) NOT NULL,  -- snake_case version for SQL
  position INTEGER NOT NULL,  -- Column order in CSV
  
  -- Type information
  data_type VARCHAR(50) NOT NULL,  -- 'NUMBER', 'DATE', 'CATEGORY', 'TEXT'
  sql_type VARCHAR(100) NOT NULL,  -- 'INTEGER', 'DECIMAL', 'VARCHAR', 'DATE'
  semantic_role VARCHAR(50),       -- 'revenue', 'customer', 'time', 'dimension'
  
  -- Data quality
  nullable BOOLEAN DEFAULT true,
  null_count INTEGER DEFAULT 0,
  null_percentage DECIMAL(5,2),
  distinct_count INTEGER,
  
  -- Statistical metadata (stored as JSONB for flexibility)
  statistics JSONB,
  /* Example for NUMBER column:
  {
    "min": 0,
    "max": 1000000,
    "mean": 45000,
    "median": 42000,
    "sum": 18432000,
    "stdDev": 12500,
    "isMonetary": true,
    "scale": "large",
    "hasOutliers": false
  }
  */
  
  /* Example for DATE column:
  {
    "min": "2024-01-01",
    "max": "2024-12-31",
    "format": "YYYY-MM-DD",
    "granularity": "day",
    "rangeInDays": 365
  }
  */
  
  /* Example for CATEGORY column:
  {
    "uniqueCount": 12,
    "cardinality": "low",
    "topValues": [
      {"value": "Electronics", "count": 5234, "percentage": 28.4},
      {"value": "Clothing", "count": 4123, "percentage": 22.3}
    ],
    "isBoolean": false
  }
  */
  
  -- SQL operation hints
  aggregation_hints JSONB,  -- ["SUM", "AVG"] for metrics
  sample_values TEXT[],     -- Example values for LLM context
  
  -- Timestamps
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  
  CONSTRAINT fk_dataset FOREIGN KEY (dataset_id) REFERENCES datasets(id) ON DELETE CASCADE,
  CONSTRAINT unique_column_per_dataset UNIQUE (dataset_id, sql_name)
);

CREATE INDEX idx_columns_dataset_id ON dataset_columns(dataset_id);
CREATE INDEX idx_columns_semantic_role ON dataset_columns(semantic_role);
CREATE INDEX idx_columns_data_type ON dataset_columns(data_type);

-- ───────────────────────────────────────────────────────────────────────────
-- 3. QUERY_HISTORY TABLE
-- Stores user queries and generated SQL for learning and caching
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE query_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset_id UUID NOT NULL,
  user_id UUID NOT NULL,
  
  -- Query details
  natural_language_query TEXT NOT NULL,
  generated_sql TEXT NOT NULL,
  
  -- Execution results
  execution_status VARCHAR(50),  -- 'success', 'error', 'timeout'
  execution_time_ms INTEGER,
  rows_returned INTEGER,
  error_message TEXT,
  
  -- User feedback (for improving SQL generation)
  user_rating INTEGER CHECK (user_rating BETWEEN 1 AND 5),
  user_feedback TEXT,
  was_edited BOOLEAN DEFAULT false,
  edited_sql TEXT,  -- If user manually corrected the SQL
  
  -- Chart metadata
  chart_type VARCHAR(50),  -- 'line', 'bar', 'pie', 'table'
  chart_config JSONB,
  
  -- Timestamps
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  
  CONSTRAINT fk_query_dataset FOREIGN KEY (dataset_id) REFERENCES datasets(id) ON DELETE CASCADE,
  CONSTRAINT fk_query_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX idx_query_dataset_id ON query_history(dataset_id);
CREATE INDEX idx_query_user_id ON query_history(user_id);
CREATE INDEX idx_query_created_at ON query_history(created_at DESC);
CREATE INDEX idx_query_nl_query ON query_history USING gin(to_tsvector('english', natural_language_query));

-- ───────────────────────────────────────────────────────────────────────────
-- 4. INSIGHTS TABLE
-- Stores auto-generated insights (from Default Insight Generator)
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE insights (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset_id UUID NOT NULL,
  
  -- Insight details
  insight_type VARCHAR(50) NOT NULL,  -- 'trend', 'anomaly', 'top_n', 'comparison'
  title VARCHAR(255) NOT NULL,
  description TEXT NOT NULL,
  
  -- Supporting data
  sql_query TEXT NOT NULL,
  result_data JSONB,  -- Cached query results
  
  -- Metadata
  priority INTEGER DEFAULT 0,  -- Higher = more important
  confidence_score DECIMAL(3,2),  -- 0.00 to 1.00
  
  -- Visualization
  chart_type VARCHAR(50),
  chart_config JSONB,
  
  -- Status
  is_visible BOOLEAN DEFAULT true,
  dismissed_at TIMESTAMP,
  
  -- Timestamps
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  
  CONSTRAINT fk_insight_dataset FOREIGN KEY (dataset_id) REFERENCES datasets(id) ON DELETE CASCADE
);

CREATE INDEX idx_insights_dataset_id ON insights(dataset_id);
CREATE INDEX idx_insights_priority ON insights(priority DESC);
CREATE INDEX idx_insights_visible ON insights(is_visible) WHERE is_visible = true;

-- ───────────────────────────────────────────────────────────────────────────
-- 5. QUERY_TEMPLATES TABLE
-- Stores common query patterns for quick access
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE query_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  
  -- Template details
  name VARCHAR(255) NOT NULL,
  description TEXT,
  pattern_type VARCHAR(50) NOT NULL,  -- 'time_series', 'top_n', 'comparison'
  
  -- Template SQL (with placeholders)
  sql_template TEXT NOT NULL,
  
  -- Applicability conditions
  requires_time_column BOOLEAN DEFAULT false,
  requires_metric_column BOOLEAN DEFAULT false,
  requires_dimension_column BOOLEAN DEFAULT false,
  
  -- Usage tracking
  usage_count INTEGER DEFAULT 0,
  
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ───────────────────────────────────────────────────────────────────────────
-- 6. HELPER VIEWS
-- ───────────────────────────────────────────────────────────────────────────

-- View to get complete dataset metadata in one query
CREATE VIEW dataset_metadata_view AS
SELECT 
  d.id,
  d.name,
  d.table_name,
  d.dataset_type,
  d.row_count,
  d.primary_metric,
  d.time_column,
  d.status,
  json_agg(
    json_build_object(
      'originalName', dc.original_name,
      'sqlName', dc.sql_name,
      'dataType', dc.data_type,
      'sqlType', dc.sql_type,
      'semanticRole', dc.semantic_role,
      'statistics', dc.statistics,
      'aggregationHints', dc.aggregation_hints,
      'sampleValues', dc.sample_values
    ) ORDER BY dc.position
  ) as columns
FROM datasets d
LEFT JOIN dataset_columns dc ON d.id = dc.dataset_id
GROUP BY d.id;

-- ───────────────────────────────────────────────────────────────────────────
-- 7. HELPFUL FUNCTIONS
-- ───────────────────────────────────────────────────────────────────────────

-- Function to update dataset's last_queried_at timestamp
CREATE OR REPLACE FUNCTION update_last_queried()
RETURNS TRIGGER AS $$
BEGIN
  UPDATE datasets 
  SET last_queried_at = CURRENT_TIMESTAMP
  WHERE id = NEW.dataset_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trigger_update_last_queried
AFTER INSERT ON query_history
FOR EACH ROW
EXECUTE FUNCTION update_last_queried();

-- ───────────────────────────────────────────────────────────────────────────
-- 8. SAMPLE DATA INSERTION (for testing)
-- ───────────────────────────────────────────────────────────────────────────

-- Example: After analyzing a sales CSV
/*
INSERT INTO datasets (user_id, name, table_name, dataset_type, row_count, primary_metric, time_column, status)
VALUES 
  ('user-uuid-here', 'Q4 2024 Sales', 'sales_q4_2024', 'sales', 18432, 'revenue', 'order_date', 'ready');

INSERT INTO dataset_columns (dataset_id, original_name, sql_name, position, data_type, sql_type, semantic_role, statistics, aggregation_hints)
VALUES
  ('dataset-uuid', 'Order Date', 'order_date', 1, 'DATE', 'DATE', 'time', 
   '{"min": "2024-01-01", "max": "2024-12-31", "granularity": "day"}', '[]'),
  ('dataset-uuid', 'Revenue', 'revenue', 2, 'NUMBER', 'DECIMAL(15,2)', 'revenue',
   '{"min": 0, "max": 50000, "mean": 1248.50, "sum": 23000000}', '["SUM", "AVG"]'),
  ('dataset-uuid', 'Category', 'category', 3, 'CATEGORY', 'VARCHAR(255)', 'dimension',
   '{"uniqueCount": 12, "topValues": [{"value": "Electronics", "count": 5234}]}', '[]');
*/