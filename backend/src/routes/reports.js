import { Router } from "express";
import { createReportsController } from "../controllers/reportsController.js";
import { requireSuperAdmin as defaultRequireSuperAdmin } from "../middleware/authMiddleware.js";

export function createReportsRouter(
  reportService,
  { requireSuperAdmin = defaultRequireSuperAdmin } = {}
) {
  const router = Router({ mergeParams: true });
  const controller = createReportsController(reportService);

  router.get("/", controller.listByClient);
  router.post("/", controller.create);
  router.get("/:reportId", controller.getById);
  router.patch("/:reportId", controller.update);
  router.patch("/:reportId/totals", requireSuperAdmin, controller.updateTotals);
  router.post("/:reportId/toggle-publish", controller.togglePublish);
  router.post("/:reportId/new-link", controller.regenerateLink);

  return router;
}
