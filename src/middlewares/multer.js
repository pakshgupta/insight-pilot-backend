import crypto from "crypto";
import fs from "fs";
import multer from "multer";
import path from "path";
import { ApiError } from "../utils/ApiError.js";

const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25 MB: the CSV is parsed in memory

const tempPath = path.resolve("public/temp");
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    if (!fs.existsSync(tempPath)) {
      fs.mkdirSync(tempPath, { recursive: true });
    }
    cb(null, "./public/temp");
  },
  filename: function (req, file, cb) {
    // Unique name so two uploads of "sales.csv" at once can't overwrite each other
    cb(null, `${Date.now()}-${crypto.randomUUID()}${path.extname(file.originalname)}`);
  },
});

const fileFilter = (req, file, cb) => {
  if (path.extname(file.originalname).toLowerCase() !== ".csv") {
    return cb(new ApiError(400, "Only .csv files are allowed"));
  }
  cb(null, true);
};

export const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: MAX_FILE_SIZE, files: 1 },
});
