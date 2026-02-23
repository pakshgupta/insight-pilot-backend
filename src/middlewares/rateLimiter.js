import rateLimit from "express-rate-limit";
import { pool } from "../config/dbConfig.js";

export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: "Too many login attempts",
});

async function getRateLimitForUser(userId, ipAddress, isDemo) {
  let query, params;

  if (isDemo) {
    // For demo users, query by IP address
    query =
      "SELECT * FROM usage_limits WHERE ip_address = $1 AND is_demo = true";
    params = [ipAddress];
  } else {
    // For authenticated users, query by user_id
    if (!userId) return null; // Important: return null if no userId
    query = "SELECT * FROM usage_limits WHERE user_id = $1 AND is_demo = false";
    params = [userId];
  }

  const result = await pool.query(query, params);
  return result.rows[0] || null;
}

export const rateLimitMiddleware = (type) => async (req, res, next) => {
  // Fix: req.headers (plural), not req.header
  const ipAddress = req.headers["x-forwarded-for"]?.split(",")[0] || req.ip;

  const user = req.user;
  const isDemo = user?.isDemo || false;

  try {
    // Pass the correct parameters based on demo status
    let limits = await getRateLimitForUser(user?.id, ipAddress, isDemo);

    if (!limits) {
      const insertQuery = isDemo
        ? "INSERT INTO usage_limits (ip_address, is_demo, chat_queries_today) VALUES ($1, true, 0) RETURNING *"
        : "INSERT INTO usage_limits (user_id, is_demo, chat_queries_today, files_uploaded_total) VALUES ($1, false, 0, 0) RETURNING *";

      const param = isDemo ? ipAddress : user?.id;

      // Safety check: ensure we have a valid parameter
      if (!param) {
        return res.status(401).json({
          error: "Authentication required",
          message: "Please log in to continue",
        });
      }

      const result = await pool.query(insertQuery, [param]);
      limits = result.rows[0];
    }

    const lastReset = new Date(limits.last_chat_reset);
    const now = new Date();
    if (now.toDateString() !== lastReset.toDateString()) {
      await pool.query(
        "UPDATE usage_limits SET chat_queries_today = 0, last_chat_reset = NOW() WHERE id = $1",
        [limits.id],
      );
      limits.chat_queries_today = 0;
    }

    // Check limits
    const maxChatQueries = isDemo ? 3 : 4;
    const maxFiles = isDemo ? 0 : 2;

    if (type === "chat" && limits.chat_queries_today >= maxChatQueries) {
      return res.status(429).json({
        error: "Rate limit exceeded",
        message: isDemo
          ? "Demo limit reached (3 queries). Create a free account for 4 daily queries!"
          : "Daily limit reached (4 queries). Try again tomorrow!",
      });
    }

    if (type === "upload" && limits.files_uploaded_total >= maxFiles) {
      return res.status(429).json({
        error: "Upload limit exceeded",
        message: "File upload limit reached (2 files max for free tier)",
      });
    }

    if (type === "chat") {
      await pool.query(
        "UPDATE usage_limits SET chat_queries_today = chat_queries_today + 1 WHERE id = $1",
        [limits.id],
      );
    } else if (type === "upload") {
      await pool.query(
        "UPDATE usage_limits SET files_uploaded_total = files_uploaded_total + 1 WHERE id = $1",
        [limits.id],
      );
    }

    next();
  } catch (error) {
    console.error("Rate limit error:", error);
    res.status(500).json({ error: "Rate limit check failed" });
  }
};
