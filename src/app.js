import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";

const app = express();

const allowedOrigins = [
  "http://localhost:5173",
  "https://insightpilot.pakshgupta.in",
];

const corsOptions = {
  origin: allowedOrigins,
  credentials: true,
};

app.use(cors(corsOptions));
app.use(express.json({ limit: "16kb" }));
app.use(express.urlencoded({ extended: true, limit: "16kb" }));
app.use(express.static("public"));
app.use(cookieParser());

import authRoute from "./routes/auth.js";
import fileRoute from "./routes/fileRoute.js";
import queryRoute from "./routes/query.js";
import testingRoute from "./routes/testing.js";

console.log("Registering routes...");
app.use("/api/v1/testing", testingRoute);
console.log("Testing route registered at /api/v1/testing");
app.use("/api/v1/files", fileRoute);
console.log("Files route registered");
app.use("/api/v1/user", authRoute);
console.log("Auth route registered");
app.use("/api/v1/queries", queryRoute);
console.log("Queries route registered");

export { app };
