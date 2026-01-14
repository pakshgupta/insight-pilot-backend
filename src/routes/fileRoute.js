import { Router } from "express";
import datasetController from "../controllers/uploadFile.js";
import { upload } from "../middlewares/multer.js";
const router = Router();
// Configure multer to save files to 'uploads/' directory
// Route to upload a file
router.post(
  "/upload",
  upload.single("file"),
  datasetController.uploadCSV.bind(datasetController)
);
export default router;
