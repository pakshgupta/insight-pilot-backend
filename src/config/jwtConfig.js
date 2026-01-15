export const jwtConfig = {
  accessToken: {
    expireId: "30m",
    issuer: "insightpilot",
    audience: "insightpilot-users",
  },
  refreshToken: {
    expireId: "15d",
  },
};
