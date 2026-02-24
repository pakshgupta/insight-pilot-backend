import { Router } from "express";

const router = Router();

console.log("Testing route file loaded!");

router.get("/test", (req, res) => {
  console.log("Test route hit!");
  res.send("Test works");
});

router.get("/drilldown", (req, res) => {
  console.log("Drilldown route hit!");
  try {
    res.send("GET works");
  } catch (error) {
    console.error("Error in drilldown route:", error);
  }
});

export default router;
