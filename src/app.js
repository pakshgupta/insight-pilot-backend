import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";

const app = express();

const corsOptions = {
  origin: "http://localhost:5173",
  methods: ["GET", "PUT", "DELETE", "POST"],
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
app.use("/api/v1/user", authRoute);
app.use("/api/v1/queries", queryRoute);
export { app };
