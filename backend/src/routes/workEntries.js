import { Router } from "express";
import { createWorkEntriesController } from "../controllers/workEntriesController.js";

export function createWorkEntriesRouter(reportService) {
  const router = Router({ mergeParams: true });
  const controller = createWorkEntriesController(reportService);

  router.get("/", controller.list);
  router.get("/export", controller.exportCsv);
  router.post("/bulk-delete", controller.bulkDelete);

  return router;
}
