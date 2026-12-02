import { Router } from "express";
import { createClientsController } from "../controllers/clientsController.js";

export function createClientsRouter(reportService) {
  const router = Router();
  const controller = createClientsController(reportService);

  router.get("/", controller.list);
  router.post("/", controller.create);
  router.get("/:clientId", controller.getById);
  router.patch("/:clientId", controller.update);

  return router;
}
