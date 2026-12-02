import { Router } from "express";
import { createImportsController } from "../controllers/importsController.js";
import { uploadSpreadsheet } from "../middleware/uploadMiddleware.js";

function maybeMultipartUpload(req, res, next) {
  if (req.is("multipart/form-data")) {
    return uploadSpreadsheet.single("file")(req, res, next);
  }
  return next();
}

export function createImportsRouter(importService) {
  const router = Router({ mergeParams: true });
  const controller = createImportsController(importService);

  router.get("/", controller.listJobs);
  router.post("/", maybeMultipartUpload, controller.submit);
  router.get("/:jobId", controller.getJob);
  router.get("/:jobId/failures", controller.getFailures);
  router.post("/:jobId/retry", controller.retryFailures);
  router.post("/:jobId/cancel", controller.cancelJob);

  return router;
}
