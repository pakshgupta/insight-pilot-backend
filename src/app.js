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

app.use("/api/v1/files", fileRoute);
app.use("/api/v1/auth", authRoute);
app.use("/api/v1/queries", queryRoute);
export { app };
