import { Router } from "express";
import { login, logout, refreshToken, register } from "../controllers/auth.js";
import { authMiddleware } from "../middlewares/auth.js";
import { csrfProtection } from "../middlewares/csrf.js";
import { loginLimiter } from "../middlewares/rateLimiter.js";

const router = Router();

router.post("/register", loginLimiter, csrfProtection, register);
router.post("/login", loginLimiter, csrfProtection, login);
router.post("/logout", authMiddleware, csrfProtection, logout);
router.post("/refresh", refreshToken);
export default router;
