import { hashToken } from "../utils/hash.js";

export class AuthService {
  static async createTokens(user, meta) {
    const accessToken = TokenService.generateAccessToken({
      userId: user._id,
      email: user.email,
      role: user.role,
    });
    const refreshToken = TokenService.generateRefreshToken();
    const refreshTokenHash = hashToken(refreshToken);
    return { accessToken, refreshToken };
  }
}
