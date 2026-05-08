import crypto from "crypto";
import redisClient from "../config/redis.js";
class QueryCache {
  constructor(ttlMinutes = 60) {
    this.ttl = ttlMinutes * 60;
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

  generateCacheKey(query, datasetId) {
    const normalized = this.normalizeQuery(query);

    return crypto
      .createHash("sha256")
      .update(`${datasetId}:${normalized}`)
      .digest("hex");
  }

  async get(query, datasetId) {
    const normalized = this.normalizeQuery(query);

    const key = this.generateCacheKey(query, datasetId);

    const cached = await redisClient.get(key);

    if (!cached) return null;

    return JSON.parse(cached);
  }

  async set(query, datasetId, value) {
    const normalized = this.normalizeQuery(query);

    const key = this.generateCacheKey(query, datasetId);

    await redisClient.setEx(key, this.ttl, JSON.stringify(value));
  }
}

export default QueryCache;
