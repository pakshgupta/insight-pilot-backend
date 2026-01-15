import crypto from "crypto";
import jwt from "jsonwebtoken";
import { jwtConfig } from "../config/jwtConfig.js";
class TokenService {
  static generateAccessToken(payload) {
    return jwt.sign(payload, process.env.JWT_ACCESS_SECRET, {
      expiresIn: jwtConfig.accessToken.expireId,
      issuer: jwtConfig.accessToken.issuer,
      audience: jwtConfig.accessToken.audience,
    });
  }

  static generateRefreshToken() {
    return crypto.randomBytes(64).toString("hex");
  }

  static verifyAccessToken(token) {
    return jwt.verify(token, process.env.JWT_ACCESS_SECRET, {
      issuer: jwtConfig.accessToken.issuer,
      audience: jwtConfig.accessToken.audience,
    });
  }
}

export default TokenService;
