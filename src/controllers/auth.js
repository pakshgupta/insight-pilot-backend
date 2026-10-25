import bcrypt from "bcrypt";
import { cookieOptions } from "../config/cookieConfig.js";
import { pool } from "../config/dbConfig.js";
import { AuthService } from "../services/authService.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { comparePasswords } from "../utils/helper.js";

export const register = asyncHandler(async (req, res) => {
  const { username, email, password } = req.body;
  if (!username || !email || !password) {
    throw new ApiError(400, "All fields are required");
  }
  // Users live in Postgres; the old Mongo lookup here never found them and
  // hung the request whenever Mongo was unreachable.
  const existingUser = await pool.query(
    `SELECT 1 FROM users WHERE email = $1`,
    [email],
  );
  if (existingUser.rowCount > 0) {
    throw new ApiError(409, "User already exist! please login");
  }

  const passwordHash = await bcrypt.hash(password, 12);

  let result;
  try {
    result = await pool.query(
      `INSERT INTO users (username, email, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, username, email`,
      [username, email, passwordHash],
    );
  } catch (err) {
    // Unique violation (email already exists)
    if (err.code === "23505") {
      throw new ApiError(409, "User already exists, please login");
    }
    throw err;
  }

  if (!result.rows.length) {
    throw new ApiError(500, "Internal server error");
  }

  const user = result.rows[0];

  const { accessToken, refreshToken } = await AuthService.createTokens(user, {
    ip: req.ip,
    ua: req.headers["user-agent"],
  });

  return res
    .status(201)
    .cookie("accessToken", accessToken, cookieOptions)
    .cookie("refreshToken", refreshToken, cookieOptions)
    .json(
      new ApiResponse(
        201,
        { id: user.id, username: user.username, email: user.email },
        "User created successfully",
      ),
    );
});

export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    throw new ApiError(400, "Email and password are required");
  }

  const result = await pool.query(
    `SELECT id, username, email, password_hash FROM users WHERE email = $1`,
    [email],
  );

  if (!result.rows.length) {
    throw new ApiError(401, "Invalid credentials");
  }

  const user = result.rows[0];

  const isPasswordValid = await comparePasswords(password, user.password_hash);

  if (!isPasswordValid) {
    throw new ApiError(401, "Invalid credentials");
  }

  const tokens = await AuthService.createTokens(user, {
    ip: req.ip,
    ua: req.get("User-Agent"),
  });

  res
    .cookie("accessToken", tokens.accessToken, cookieOptions)
    .cookie("refreshToken", tokens.refreshToken, cookieOptions)
    .status(200)
    .json(
      new ApiResponse(
        200,
        { id: user.id, username: user.username, email: user.email },
        "Login successful",
      ),
    );
});

// No auth middleware: logging out must work even with an expired access
// token. Revoking the refresh token is what actually ends the session.
export const logout = asyncHandler(async (req, res) => {
  const refreshToken = req.cookies.refreshToken;
  if (refreshToken) {
    await AuthService.revokeRefreshToken(refreshToken);
  }

  res
    .clearCookie("accessToken", cookieOptions)
    .clearCookie("refreshToken", cookieOptions)
    .status(200)
    .json(new ApiResponse(200, null, "Logout successful"));
});

export const refreshToken = asyncHandler(async (req, res) => {
  const refreshToken = req.cookies.refreshToken;

  if (!refreshToken) {
    throw new ApiError(401, "Unauthorized: No refresh token provided");
  }

  // Verify refresh token from database
  const storedToken = await AuthService.verifyRefreshToken(refreshToken);

  if (!storedToken) {
    throw new ApiError(401, "Invalid or expired refresh token");
  }

  // Get user details
  const result = await pool.query(
    `SELECT id, username, email FROM users WHERE id = $1`,
    [storedToken.user_id],
  );

  if (!result.rows.length) {
    throw new ApiError(401, "User not found");
  }

  const user = result.rows[0];

  // Revoke old refresh token
  await AuthService.revokeRefreshToken(refreshToken);

  // Create new tokens
  const tokens = await AuthService.createTokens(user, {
    ip: req.ip,
    ua: req.headers["user-agent"],
  });

  res
    .cookie("accessToken", tokens.accessToken, cookieOptions)
    .cookie("refreshToken", tokens.refreshToken, cookieOptions)
    .status(200)
    .json(new ApiResponse(200, null, "Token refreshed successfully"));
});

// NEW: Verify authentication endpoint
export const verify = asyncHandler(async (req, res) => {
  // This endpoint is protected by authMiddleware
  // If we reach here, the token is valid
  const { user_id, email } = req.user;
  const result = await pool.query(
    `SELECT id, username, email FROM users WHERE id = $1`,
    [user_id],
  );

  if (!result.rows.length) {
    throw new ApiError(401, "User not found");
  }

  const user = result.rows[0];

  res
    .status(200)
    .json(
      new ApiResponse(
        200,
        { id: user.id, username: user.username, email: user.email },
        "Authentication verified",
      ),
    );
});
