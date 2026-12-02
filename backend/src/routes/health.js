import { Router } from "express";
import { env } from "../config/env.js";
import { isDBConnected } from "../config/db.js";
import { metaApiService } from "../services/metaApiService.js";
import { getImportWorkerStatus } from "../workers/importWorker.js";

export function createHealthRouter() {
  const router = Router();

  router.get("/", (req, res) => {
    res.json({
      success: true,
      service: "Work Reports API",
      database: isDBConnected() ? "connected" : "disconnected",
      queueDriver: "mongodb",
      worker: getImportWorkerStatus(),
      metaApiConfigured: metaApiService.isConfigured(),
      metaApiVersion: env.meta.apiVersion,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  return router;
}
