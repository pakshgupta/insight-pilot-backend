import { Router } from "express";
import datasetController, { uploadFile } from "../controllers/uploadFile.js";
import { authMiddleware } from "../middlewares/auth.js";
import { upload } from "../middlewares/multer.js";
const router = Router();
// Configure multer to save files to 'uploads/' directory
// Route to upload a file
router.use(authMiddleware);

router.post(
  "/upload",
  upload.single("file"),
  datasetController.uploadCSV.bind(datasetController),
);
router.post("/upload-on-cloudinary", upload.single("file"), uploadFile);
router.get("/", datasetController.getCsvFiles.bind(datasetController));
router.get("/test", datasetController.testapi.bind(datasetController));
router.get(
  "/datasets/:id/preview",
  datasetController.csvPreview.bind(datasetController),
);
router.get(
  "/datasets/:id/insights",
  datasetController.getInsights.bind(datasetController),
);

export default router;
