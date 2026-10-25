import { Pool } from "pg";

const baseConfig = {
  host: process.env.POSTGRES_HOST,
  database: process.env.POSTGRES_DATABASE,
  port: process.env.POSTGRES_PORT || 5432,
  ssl: {
    rejectUnauthorized: false,
  },
};

export const pool = new Pool({
  ...baseConfig,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});

// AI-generated SQL runs as a separate low-privilege login that can only SELECT
// from dataset tables (see models/ai_readonly_role.sql). Without it we fall
// back to the main pool; SafeSqlExecutor still enforces a READ ONLY
// transaction, a timeout and a table allow-list, but the role is the real wall.
export const aiDbRole = process.env.POSTGRES_AI_USER || null;

export const aiPool = aiDbRole
  ? new Pool({
      ...baseConfig,
      user: aiDbRole,
      password: process.env.POSTGRES_AI_PASSWORD,
      max: 5,
    })
  : pool;

if (!aiDbRole && process.env.NODE_ENV !== "test") {
  console.warn(
    "⚠️ POSTGRES_AI_USER not set: AI SQL runs with the main database user.",
  );
}
