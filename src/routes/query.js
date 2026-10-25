import { Router } from "express";
import queryController from "../controllers/queryController.js";
import { authMiddleware } from "../middlewares/auth.js";
import { requireDatasetOwner } from "../middlewares/datasetOwner.js";
import { askLimiter } from "../middlewares/rateLimiter.js";
const router = Router();

router.use(authMiddleware);

router.post(
  "/ask",
  askLimiter,
  requireDatasetOwner,
  queryController.askQuery.bind(queryController),
);

router.get(
  "/history/:datasetId",
  requireDatasetOwner,
  queryController.getQueryHistory.bind(queryController),
);

// rerun / feedback take a queryId; ownership is checked in the controller
// against query_history.user_id.
router.post(
  "/rerun/:queryId",
  queryController.rerunQuery.bind(queryController),
);

router.get(
  "/suggestions/:datasetId",
  requireDatasetOwner,
  queryController.getSuggestions.bind(queryController),
);

router.post(
  "/feedback/:queryId",
  queryController.submitFeedback.bind(queryController),
);

export default router;
