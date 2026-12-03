import { Router } from "express";
import {
  createWorkEntriesController,
  requireSuperAdmin,
} from "../controllers/workEntriesController.js";

export function createWorkEntriesRouter(reportService) {
  const router = Router({ mergeParams: true });
  const controller = createWorkEntriesController(reportService);

  router.get("/", controller.list);
  router.get("/export", controller.exportCsv);
  router.post("/refresh", requireSuperAdmin, controller.refreshBatch);
  router.patch("/:entryId/metrics", requireSuperAdmin, controller.updateMetrics);
  router.post("/:entryId/refresh", requireSuperAdmin, controller.refreshOne);
  router.post("/bulk-delete", controller.bulkDelete);

  return router;
}
