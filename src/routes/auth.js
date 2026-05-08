import { Router } from "express";
import {
  demoLogin,
  getRateLimits,
  login,
  logout,
  refreshToken,
  register,
  verify,
} from "../controllers/auth.js";
import { authMiddleware } from "../middlewares/auth.js";
import { csrfProtection } from "../middlewares/csrf.js";
import { loginLimiter } from "../middlewares/rateLimiter.js";

const router = Router();

router.post("/register", loginLimiter, register);
router.post("/login", loginLimiter, login);
router.post("/demo-login", loginLimiter, demoLogin);
router.post("/logout", authMiddleware, csrfProtection, logout);
router.post("/refresh", refreshToken); // No authMiddleware needed for refresh
router.get("/verify", authMiddleware, verify); // NEW: Verify endpoint

router.get("/rate-limits", authMiddleware, getRateLimits);
export default router;
