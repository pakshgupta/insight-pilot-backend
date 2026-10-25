import rateLimit, { ipKeyGenerator } from "express-rate-limit";

export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: "Too many login attempts",
});

// /ask can cost up to 3 LLM calls, so cap it per user (falls back to IP).
export const askLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  keyGenerator: (req) => req.user?.user_id ?? ipKeyGenerator(req.ip),
  message: {
    success: false,
    error: "Too many questions. Please wait a minute and try again.",
  },
});
