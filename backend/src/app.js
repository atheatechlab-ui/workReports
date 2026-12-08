import crypto from "crypto";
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

export const PRODUCTION_FRONTEND_ORIGIN = "https://work-reports-three.vercel.app";

const LOCAL_DEV_ORIGINS = [
  "http://localhost:3002",
  "http://127.0.0.1:3002",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];

const CORS_ALLOWED_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const CORS_ALLOWED_HEADERS = ["Content-Type", "Authorization"];

export function normalizeOrigin(rawOrigin = "") {
  const trimmed = String(rawOrigin || "").trim();
  if (!trimmed || trimmed.toLowerCase() === "null") return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return parsed.origin;
  } catch {
    return "";
  }
}

export function buildAllowedCorsOrigins(options = {}) {
  const nodeEnv = options.nodeEnv ?? env.nodeEnv;
  const clientUrl =
    options.clientUrl !== undefined ? options.clientUrl : env.clientUrl;
  const rawExtraOrigins =
    options.corsAllowedOrigins !== undefined
      ? options.corsAllowedOrigins
      : env.corsAllowedOrigins;

  const extraOrigins = Array.isArray(rawExtraOrigins)
    ? rawExtraOrigins
    : String(rawExtraOrigins || "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);

  const candidates = [
    PRODUCTION_FRONTEND_ORIGIN,
    clientUrl,
    ...extraOrigins,
    ...(nodeEnv !== "production" ? LOCAL_DEV_ORIGINS : []),
  ];

  const allowed = new Set();
  for (const candidate of candidates) {
    const normalized = normalizeOrigin(candidate);
    if (normalized) {
      allowed.add(normalized);
    }
  }
  return Array.from(allowed);
}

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

  const allowedOrigins = buildAllowedCorsOrigins({
    nodeEnv: deps.nodeEnv,
    clientUrl: deps.clientUrl,
    corsAllowedOrigins: deps.corsAllowedOrigins,
  });
  const allowedOriginSet = new Set(allowedOrigins);

  const isApprovedOrigin = (origin = "") => {
    const normalized = normalizeOrigin(origin);
    return Boolean(normalized && allowedOriginSet.has(normalized));
  };

  const applyCorsHeaders = (req, res) => {
    const existingVary = res.getHeader("Vary");
    if (!existingVary) {
      res.setHeader("Vary", "Origin");
    } else if (!String(existingVary).toLowerCase().includes("origin")) {
      res.setHeader("Vary", `${existingVary}, Origin`);
    }

    const requestOrigin = req.headers?.origin;
    if (requestOrigin && isApprovedOrigin(requestOrigin)) {
      res.setHeader("Access-Control-Allow-Origin", normalizeOrigin(requestOrigin));
      res.setHeader("Access-Control-Allow-Methods", CORS_ALLOWED_METHODS.join(","));
      res.setHeader("Access-Control-Allow-Headers", CORS_ALLOWED_HEADERS.join(","));
    }
  };

  const corsMiddleware = cors({
    origin: (origin, callback) => {
      if (!origin || isApprovedOrigin(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    methods: CORS_ALLOWED_METHODS,
    allowedHeaders: CORS_ALLOWED_HEADERS,
    credentials: false,
    optionsSuccessStatus: 204,
  });

  app.use((req, res, next) => {
    req.applyCorsHeaders = applyCorsHeaders;
    return next();
  });
  app.use(corsMiddleware);
  app.options("/{*splat}", corsMiddleware);
  app.use((req, res, next) => {
    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }
    return next();
  });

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
  const configuredCronSecret =
    deps.cronSecret !== undefined
      ? String(deps.cronSecret || "")
      : env.viewsSync?.cronSecret || "";

  const requireCronOrSuperAdmin = (req, res, next) => {
    const authHeader = String(req.headers?.authorization || "");
    const bearerToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    if (
      configuredCronSecret &&
      bearerToken &&
      bearerToken.length === configuredCronSecret.length &&
      crypto.timingSafeEqual(
        Buffer.from(bearerToken),
        Buffer.from(configuredCronSecret)
      )
    ) {
      return next();
    }
    return requireAuth(req, res, (authErr) => {
      if (authErr) return next(authErr);
      return requireSuperAdmin(req, res, next);
    });
  };

  const handleCronViewsSync = async (req, res, next) => {
    try {
      const payload = { ...(req.query || {}), ...(req.body || {}) };
      const summary = await reportService.runAutomaticViewsSyncCycle({
        reportId: payload.reportId || null,
        clientId: payload.clientId || null,
        maxReports: Number.parseInt(payload.maxReports, 10) || 5,
        batchSize: Number.parseInt(payload.batchSize, 10) || undefined,
        maxBatchesPerReport:
          Number.parseInt(payload.maxBatchesPerReport, 10) || undefined,
        allowApifyFallback:
          payload.allowApifyFallback === "false" ||
          payload.allowApifyFallback === false
            ? false
            : undefined,
      });
      res.json({ success: true, ...summary });
    } catch (err) {
      next(err);
    }
  };

  app.get("/api/cron/views-sync", requireCronOrSuperAdmin, handleCronViewsSync);
  app.post("/api/cron/views-sync", requireCronOrSuperAdmin, handleCronViewsSync);
  app.get(
    "/api/cron/views-sync/diagnostics",
    requireCronOrSuperAdmin,
    async (req, res, next) => {
      try {
        const attemptMetaRefresh =
          req.query?.attemptMetaRefresh === "true" ||
          req.query?.attemptMetaRefresh === "1";
        const diagnostics = await reportService.getViewsSyncDiagnostics({
          attemptMetaRefresh,
        });
        res.json({ success: true, ...diagnostics });
      } catch (err) {
        next(err);
      }
    }
  );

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
