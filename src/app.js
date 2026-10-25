import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";

const app = express();

// Render sits behind a proxy; without this every visitor shares one IP and
// therefore one rate-limit bucket.
app.set("trust proxy", 1);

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

// Cheap, DB-free endpoint for wake-up pings and uptime monitors.
app.get(["/health", "/api/v1/health"], (_req, res) => {
  res.status(200).json({ status: "ok" });
});

app.use("/api/v1/files", fileRoute);
app.use("/api/v1/auth", authRoute);
app.use("/api/v1/queries", queryRoute);

app.use((req, res) => {
  res.status(404).json({
    success: false,
    statusCode: 404,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

// Every error ends here, so clients always get JSON (Express's default
// handler returns an HTML page). `error` mirrors `message` because some
// frontend calls read one and some the other.
app.use((err, _req, res, _next) => {
  let statusCode = err.statusCode || err.status || 500;
  if (err.code === "LIMIT_FILE_SIZE") statusCode = 413;
  else if (err.name === "MulterError") statusCode = 400;

  if (statusCode >= 500) console.error("Unhandled error:", err);

  const message =
    statusCode >= 500 ? "Internal server error" : err.message || "Request failed";

  res.status(statusCode).json({
    success: false,
    statusCode,
    message,
    error: message,
    errors: err.errors || [],
  });
});

export { app };
