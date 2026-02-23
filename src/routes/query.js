import { Router } from "express";
import queryController from "../controllers/queryController.js";
import { authMiddleware } from "../middlewares/auth.js";
const router = Router();

router.use(authMiddleware);

router.post(
  "/ask",
  // rateLimitMiddleware("chat"),
  queryController.askQuery.bind(queryController),
);

router.get(
  "/history/:datasetId",
  queryController.getQueryHistory.bind(queryController),
);

router.post(
  "/rerun/:queryId",
  // rateLimitMiddleware("chat"),
  queryController.rerunQuery.bind(queryController),
);

router.get(
  "/suggestions/:datasetId",
  queryController.getSuggestions.bind(queryController),
);

router.post(
  "/feedback/:queryId",
  queryController.submitFeedback.bind(queryController),
);

export default router;
