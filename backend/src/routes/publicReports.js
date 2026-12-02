import { Router } from "express";
import { createPublicReportsController } from "../controllers/publicReportsController.js";

export function createPublicReportsRouter(reportService) {
  const router = Router();
  const controller = createPublicReportsController(reportService);

  router.get("/:token", controller.getByToken);
  router.get("/:token/export", controller.exportCsv);

  return router;
}
