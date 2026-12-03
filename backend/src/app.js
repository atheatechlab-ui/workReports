import express from "express";
import cors from "cors";
import { env } from "./config/env.js";
import { connectDB, isDBConnected } from "./config/db.js";
import { reportService as defaultReportService } from "./services/reportService.js";
import { importService as defaultImportService } from "./services/importService.js";
import { createHealthRouter } from "./routes/health.js";
import { createAuthRouter } from "./routes/auth.js";
import { createClientsRouter } from "./routes/clients.js";
import { createReportsRouter } from "./routes/reports.js";
import { createWorkEntriesRouter } from "./routes/workEntries.js";
import { createImportsRouter } from "./routes/imports.js";
import { createPublicReportsRouter } from "./routes/publicReports.js";
import { createMediaRouter } from "./routes/media.js";
import {
  createAuthMiddleware,
  defaultAuthMiddleware,
} from "./middleware/authMiddleware.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";

export function createApp(deps = {}) {
  const app = express();
  const reportService = deps.reportService || defaultReportService;
  const importService = deps.importService || defaultImportService;
  const authMiddleware =
    deps.authMiddleware ||
    (deps.verifyIdToken || deps.UserModel || deps.superAdminEmails || deps.superAdminUids
      ? createAuthMiddleware({
          verifyIdToken: deps.verifyIdToken,
          UserModel: deps.UserModel,
          superAdminEmails: deps.superAdminEmails,
          superAdminUids: deps.superAdminUids,
        })
      : defaultAuthMiddleware);

  const allowedOrigins = Array.from(
    new Set(
      [
        env.clientUrl,
        ...env.corsAllowedOrigins,
        "http://localhost:3002",
        "http://127.0.0.1:3002",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
      ].filter(Boolean)
    )
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      credentials: true,
      allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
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

  // Public routes (health check, client report share links, public thumbnail proxy)
  app.use("/api/health", createHealthRouter());
  app.use("/api/client-reports", createPublicReportsRouter(reportService));
  app.use("/api/media", createMediaRouter(deps.mediaOptions));

  // Protected internal WorkReports & administrative APIs (Firebase Bearer token required)
  const { requireAuth, requireSuperAdmin } = authMiddleware;
  app.use("/api/auth", requireAuth, createAuthRouter({ UserModel: deps.UserModel }));
  app.use("/api/clients", requireAuth, createClientsRouter(reportService));
  app.use(
    "/api/clients/:clientId/reports",
    requireAuth,
    createReportsRouter(reportService, { requireSuperAdmin })
  );
  app.use(
    "/api/clients/:clientId/reports/:reportId/entries",
    requireAuth,
    createWorkEntriesRouter(reportService, { requireSuperAdmin })
  );
  app.use(
    "/api/clients/:clientId/reports/:reportId/imports",
    requireAuth,
    createImportsRouter(importService)
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
