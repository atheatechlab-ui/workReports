import { reportService as defaultReportService } from "../services/reportService.js";
import { env } from "../config/env.js";

export function requireSuperAdmin(req, res, next) {
  if (req.headers["x-preview-token"] || req.query?.token) {
    return res.status(403).json({
      success: false,
      message:
        "Forbidden: client preview access is not permitted to edit metrics.",
    });
  }

  if (env.internalApiKey) {
    const bearer = String(req.headers.authorization || "");
    const bearerToken = bearer.toLowerCase().startsWith("bearer ")
      ? bearer.slice(7).trim()
      : "";
    const providedKey = String(
      req.headers["x-internal-api-key"] || bearerToken || ""
    ).trim();
    if (!providedKey || providedKey !== env.internalApiKey) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: valid admin API credential required.",
      });
    }
  }

  const role = String(req.user?.role || req.headers["x-admin-role"] || "")
    .trim()
    .toLowerCase();

  if (role !== "super_admin") {
    return res.status(403).json({
      success: false,
      message: "Forbidden: Super Admin access is required to edit metrics.",
    });
  }

  req.adminActor =
    String(
      req.user?.email ||
        req.user?.name ||
        req.headers["x-admin-actor"] ||
        "super_admin"
    ).trim() || "super_admin";

  return next();
}

export function createWorkEntriesController(service = defaultReportService) {
  return {
    async list(req, res, next) {
      try {
        const result = await service.listWorkEntries(
          req.params.clientId,
          req.params.reportId,
          {
            category: req.query.category,
            postType: req.query.postType,
            status: req.query.status,
            dateFrom: req.query.dateFrom || req.query.from,
            dateTo: req.query.dateTo || req.query.to,
            search: req.query.search,
            page: req.query.page,
            limit: req.query.limit,
          }
        );
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async exportCsv(req, res, next) {
      try {
        const csv = await service.exportWorkEntriesCsv(
          req.params.clientId,
          req.params.reportId,
          {
            category: req.query.category,
            postType: req.query.postType,
            status: req.query.status,
            dateFrom: req.query.dateFrom || req.query.from,
            dateTo: req.query.dateTo || req.query.to,
            search: req.query.search,
          }
        );
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="work-report-${req.params.reportId}.csv"`
        );
        res.send(csv);
      } catch (err) {
        next(err);
      }
    },

    async bulkDelete(req, res, next) {
      try {
        const entryIds = Array.isArray(req.body?.entryIds)
          ? req.body.entryIds
          : [];
        const result = await service.deleteWorkEntries(
          req.params.clientId,
          req.params.reportId,
          entryIds
        );
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async updateMetrics(req, res, next) {
      try {
        const entry = await service.updateWorkEntryMetrics(
          req.params.clientId,
          req.params.reportId,
          req.params.entryId,
          req.body || {},
          { name: req.adminActor || "super_admin", role: "super_admin" }
        );
        res.json({ success: true, entry });
      } catch (err) {
        next(err);
      }
    },

    async refreshOne(req, res, next) {
      try {
        const result = await service.refreshWorkEntryMetrics(
          req.params.clientId,
          req.params.reportId,
          req.params.entryId
        );
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async refreshBatch(req, res, next) {
      try {
        const { category, entryIds, limit, afterId, onlyMissingViews } =
          req.body || {};
        const result = await service.refreshEligibleReportMetrics(
          req.params.clientId,
          req.params.reportId,
          { category, entryIds, limit, afterId, onlyMissingViews }
        );
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },
  };
}
