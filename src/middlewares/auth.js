import TokenService from "../services/TokenService.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const authMiddleware = asyncHandler(async (req, _, next) => {
  const token = req.cookies.accessToken;
  if (!token) {
    throw new ApiError(401, "Unauthorized: No token provided");
  }
  const payload = TokenService.verifyAccessToken(token);
  if (!payload) {
    throw new ApiError(401, "Unauthorized: Invalid token");
  }

  req.user = {
    user_id: payload.user_id,
    email: payload.email,
    isDemo: payload.isDemo,
  };
  next();
});
