import { hashToken } from "../utils/hash.js";
import TokenService from "./TokenService.js";

export class AuthService {
  static async createTokens(user, meta) {
    const accessToken = TokenService.generateAccessToken({
      userId: user.id,
      email: user.email,
    });
    const refreshToken = TokenService.generateRefreshToken();
    const refreshTokenHash = hashToken(refreshToken);
    return { accessToken, refreshToken, refreshTokenHash };
  }
}
