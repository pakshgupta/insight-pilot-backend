import crypto from "crypto";
import { pool } from "../config/dbConfig.js";
import TokenService from "./TokenService.js";

export class AuthService {
  /**
   * Create access and refresh tokens for a user
   */
  static async createTokens(user, metadata = {}) {
    const accessToken = TokenService.generateAccessToken({
      user_id: user.id,
      email: user.email,
      isDemo: meta.isDemo ?? false,
    });

    const refreshToken = TokenService.generateRefreshToken();
    const refreshTokenHash = this.hashToken(refreshToken);

    // Store refresh token in database with UUID
    await pool.query(
      `INSERT INTO refresh_tokens (user_id, token_hash, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '15 days')`,
      [user.id, refreshTokenHash, metadata.ip || null, metadata.ua || null],
    );

    return { accessToken, refreshToken };
  }

  /**
   * Verify refresh token
   */
  static async verifyRefreshToken(token) {
    const tokenHash = this.hashToken(token);

    const result = await pool.query(
      `SELECT * FROM refresh_tokens 
       WHERE token_hash = $1 
       AND expires_at > NOW() 
       AND revoked = false`,
      [tokenHash],
    );

    return result.rows[0] || null;
  }

  /**
   * Revoke refresh token
   */
  static async revokeRefreshToken(token) {
    const tokenHash = this.hashToken(token);

    await pool.query(
      `UPDATE refresh_tokens 
       SET revoked = true,
           revoked_at = NOW()
       WHERE token_hash = $1`,
      [tokenHash],
    );
  }

  /**
   * Revoke all refresh tokens for a user
   */
  static async revokeAllUserTokens(userId) {
    await pool.query(
      `UPDATE refresh_tokens 
       SET revoked = true,
           revoked_at = NOW()
       WHERE user_id = $1 AND revoked = false`,
      [userId],
    );
  }

  /**
   * Clean up expired tokens (can be run as a cron job)
   */
  static async cleanupExpiredTokens() {
    const result = await pool.query(
      `DELETE FROM refresh_tokens 
       WHERE expires_at < NOW() - INTERVAL '30 days'
       RETURNING id`,
    );

    return result.rowCount;
  }

  /**
   * Get active sessions for a user
   */
  static async getUserSessions(userId) {
    const result = await pool.query(
      `SELECT 
        id,
        ip_address,
        user_agent,
        created_at,
        expires_at
       FROM refresh_tokens 
       WHERE user_id = $1 
       AND revoked = false 
       AND expires_at > NOW()
       ORDER BY created_at DESC`,
      [userId],
    );

    return result.rows;
  }

  /**
   * Revoke specific session by token ID
   */
  static async revokeSession(userId, sessionId) {
    await pool.query(
      `UPDATE refresh_tokens 
       SET revoked = true,
           revoked_at = NOW()
       WHERE id = $1 AND user_id = $2`,
      [sessionId, userId],
    );
  }

  /**
   * Hash token for storage
   */
  static hashToken(token) {
    return crypto.createHash("sha256").update(token).digest("hex");
  }
}
