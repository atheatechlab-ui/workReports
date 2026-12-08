import { reportService as defaultReportService } from "../services/reportService.js";
import { getRequiredOrganizationId } from "../middleware/authMiddleware.js";

export function createReportsController(service = defaultReportService) {
  return {
    async listByClient(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const reports = await service.listReportsByClient(req.params.clientId, {
          status: req.query.status,
          search: req.query.search,
          organizationId,
        });
        res.json({ success: true, reports });
      } catch (err) {
        next(err);
      }
    },

    async getById(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const report = await service.getReportById(
          req.params.clientId,
          req.params.reportId,
          { organizationId }
        );
        res.json({ success: true, report });
      } catch (err) {
        next(err);
      }
    },

    async create(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const report = await service.createReport(
          req.params.clientId,
          req.body,
          {
            organizationId,
            createdByUid: req.user?.uid || "",
          }
        );
        res.status(201).json({ success: true, report });
      } catch (err) {
        next(err);
      }
    },

    async update(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const report = await service.updateReport(
          req.params.clientId,
          req.params.reportId,
          req.body,
          { organizationId }
        );
        res.json({ success: true, report });
      } catch (err) {
        next(err);
      }
    },

    async togglePublish(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const report = await service.togglePublish(
          req.params.clientId,
          req.params.reportId,
          { organizationId }
        );
        res.json({ success: true, report });
      } catch (err) {
        next(err);
      }
    },

    async regenerateLink(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const report = await service.regeneratePreviewToken(
          req.params.clientId,
          req.params.reportId,
          { organizationId }
        );
        res.json({ success: true, report, publicToken: report.publicToken });
      } catch (err) {
        next(err);
      }
    },

    async updateTotals(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const report = await service.updateReportTotals(
          req.params.clientId,
          req.params.reportId,
          req.body || {},
          {
            name: req.adminActor || "super_admin",
            role: "super_admin",
            organizationId,
          }
        );
        res.json({ success: true, report });
      } catch (err) {
        next(err);
      }
    },
  };
}
