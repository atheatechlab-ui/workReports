import { reportService as defaultReportService } from "../services/reportService.js";

export function createPublicReportsController(service = defaultReportService) {
  return {
    async getByToken(req, res, next) {
      try {
        const data = await service.getPublicReportByToken(req.params.token, {
          allowDraftPreview: req.query.preview === "true",
          page: req.query.page,
          limit: req.query.limit,
          category: req.query.category,
          dateFrom: req.query.dateFrom || req.query.from,
          dateTo: req.query.dateTo || req.query.to,
          search: req.query.search,
        });
        res.json({ success: true, ...data });
      } catch (err) {
        next(err);
      }
    },

    async exportCsv(req, res, next) {
      try {
        const { csv } = await service.exportPublicReportCsv(req.params.token, {
          allowDraftPreview: req.query.preview === "true",
          category: req.query.category,
          dateFrom: req.query.dateFrom || req.query.from,
          dateTo: req.query.dateTo || req.query.to,
          search: req.query.search,
        });
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="client-work-report.csv"'
        );
        res.send(csv);
      } catch (err) {
        next(err);
      }
    },
  };
}
