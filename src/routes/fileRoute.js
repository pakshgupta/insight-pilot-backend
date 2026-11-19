import { Router } from "express";
import {
  deleteDataset,
  exportCsv,
  getFindings,
  getProfile,
  getRows,
  renameDataset,
} from "../controllers/datasetExplorer.js";
import datasetController, { uploadFile } from "../controllers/uploadFile.js";
import { authMiddleware } from "../middlewares/auth.js";
import { requireDatasetOwner } from "../middlewares/datasetOwner.js";
import { upload } from "../middlewares/multer.js";
const router = Router();

router.use(authMiddleware);

router.post(
  "/upload",
  upload.single("file"),
  datasetController.uploadCSV.bind(datasetController),
);
router.post("/upload-on-cloudinary", upload.single("file"), uploadFile);
router.get("/", datasetController.getCsvFiles.bind(datasetController));
router.get(
  "/datasets/:id/preview",
  requireDatasetOwner,
  datasetController.csvPreview.bind(datasetController),
);
router.get(
  "/datasets/:id/insights",
  requireDatasetOwner,
  datasetController.getInsights.bind(datasetController),
);

// Explorer: findings, column profile, paged rows, export, manage
router.get("/datasets/:id/findings", requireDatasetOwner, getFindings);
router.get("/datasets/:id/profile", requireDatasetOwner, getProfile);
router.get("/datasets/:id/rows", requireDatasetOwner, getRows);
router.get("/datasets/:id/export", requireDatasetOwner, exportCsv);
router.patch("/datasets/:id", requireDatasetOwner, renameDataset);
router.delete("/datasets/:id", requireDatasetOwner, deleteDataset);

export default router;
