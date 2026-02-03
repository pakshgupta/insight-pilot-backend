import { Router } from "express";
import { login, logout, refreshToken, register } from "../controllers/auth.js";
import { authMiddleware } from "../middlewares/auth.js";
import { csrfProtection } from "../middlewares/csrf.js";
import { loginLimiter } from "../middlewares/rateLimiter.js";

const router = Router();

router.post("/register", loginLimiter, register);
router.post("/login", loginLimiter, login);
router.post("/logout", authMiddleware, csrfProtection, logout);
router.post("/refresh", authMiddleware, refreshToken);
export default router;
