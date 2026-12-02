import express from "express";
import cors from "cors";
import { env } from "./config/env.js";
import { connectDB, isDBConnected } from "./config/db.js";
import { reportService as defaultReportService } from "./services/reportService.js";
import { importService as defaultImportService } from "./services/importService.js";
import { createHealthRouter } from "./routes/health.js";
import { createClientsRouter } from "./routes/clients.js";
import { createReportsRouter } from "./routes/reports.js";
import { createWorkEntriesRouter } from "./routes/workEntries.js";
import { createImportsRouter } from "./routes/imports.js";
import { createPublicReportsRouter } from "./routes/publicReports.js";
import { createMediaRouter } from "./routes/media.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";

export function createApp(deps = {}) {
  const app = express();
  const reportService = deps.reportService || defaultReportService;
  const importService = deps.importService || defaultImportService;

  const allowedOrigins = [
    env.clientUrl,
    "http://localhost:3002",
    "http://127.0.0.1:3002",
  ].filter(Boolean);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      credentials: true,
    })
  );

  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ extended: true, limit: "10mb" }));

  // Ensure MongoDB connection is ready for live API routes when not mocked in tests
  if (!deps.reportService && !deps.importService) {
    app.use(async (req, res, next) => {
      if (req.path === "/api/health" || isDBConnected()) {
        return next();
      }
      try {
        await connectDB();
        return next();
      } catch (err) {
        return next(
          Object.assign(
            new Error(`Database unavailable: ${err.message}`),
            { statusCode: 503 }
          )
        );
      }
    });
  }

  app.use("/api/health", createHealthRouter());
  app.use("/api/clients", createClientsRouter(reportService));
  app.use("/api/clients/:clientId/reports", createReportsRouter(reportService));
  app.use(
    "/api/clients/:clientId/reports/:reportId/entries",
    createWorkEntriesRouter(reportService)
  );
  app.use(
    "/api/clients/:clientId/reports/:reportId/imports",
    createImportsRouter(importService)
  );
  app.use("/api/client-reports", createPublicReportsRouter(reportService));
  app.use("/api/media", createMediaRouter(deps.mediaOptions));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
