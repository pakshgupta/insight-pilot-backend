import TokenService from "../services/TokenService.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const authMiddleware = asyncHandler(async (req, _, next) => {
  const token = req.cookies.accessToken;
  if (!token) {
    return ApiError(401, "Unauthorized: No token provided");
  }
  const payload = TokenService.verifyAccessToken(token);
  req.user = {
    user_id: payload.userId,
    role: payload.role,
  };
  next();
});
