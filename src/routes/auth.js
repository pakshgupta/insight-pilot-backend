import { Router } from "express";
import {
  login,
  logout,
  refreshToken,
  register,
  verify,
} from "../controllers/auth.js";
import { authMiddleware } from "../middlewares/auth.js";
import { loginLimiter } from "../middlewares/rateLimiter.js";

const router = Router();

router.post("/register", loginLimiter, register);
router.post("/login", loginLimiter, login);
// csurf was removed: the frontend never sent a token, so every logout got a
// 403 and the session was never revoked server-side.
router.post("/logout", logout);
router.post("/refresh", refreshToken); // No authMiddleware needed for refresh
router.get("/verify", authMiddleware, verify); // NEW: Verify endpoint

export default router;
