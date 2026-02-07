import fs from "fs";
import multer from "multer";
import path from "path";

const tempPath = path.resolve("public/temp");
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    if (!fs.existsSync(tempPath)) {
      fs.mkdirSync(tempPath, { recursive: true });
    }
    cb(null, "./public/temp");
  },
  filename: function (req, file, cb) {
    cb(null, file.originalname);
  },
});

export const upload = multer({ storage });
