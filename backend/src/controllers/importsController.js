import { env } from "../config/env.js";
import { importService as defaultImportService } from "../services/importService.js";
import { getRequiredOrganizationId } from "../middleware/authMiddleware.js";
import { parseSpreadsheetBuffer } from "../utils/fileParser.js";

function parseJsonRows(body = {}) {
  if (typeof body.url === "string" && body.url.trim()) {
    return {
      sourceType: "one_link",
      rows: [
        {
          rowIndex: 1,
          url: body.url.trim(),
          date: body.date || body.defaultDate || "",
          category: body.category || body.defaultCategory || "",
          status: body.status || body.defaultStatus || "",
          member: body.member || body.defaultMember || "",
        },
      ],
    };
  }

  if (Array.isArray(body.urls)) {
    return {
      sourceType: "bulk_paste",
      rows: body.urls
        .map((item, idx) =>
          typeof item === "string"
            ? { rowIndex: idx + 1, url: item.trim() }
            : { rowIndex: idx + 1, ...item }
        )
        .filter((r) => r.url),
    };
  }

  if (typeof body.urlsText === "string" || typeof body.text === "string") {
    const rawText = body.urlsText ?? body.text ?? "";
    const lines = rawText
      .split(/[\r\n]+/)
      .map((l) => l.trim())
      .filter(Boolean);
    return {
      sourceType: "bulk_paste",
      rows: lines.map((url, idx) => ({ rowIndex: idx + 1, url })),
    };
  }

  return { sourceType: "bulk_paste", rows: [] };
}

export function createImportsController(service = defaultImportService) {
  return {
    async submit(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const { clientId, reportId } = req.params;
        let sourceType;
        let rows;
        let fileName = "";

        if (req.file) {
          const parsed = parseSpreadsheetBuffer(
            req.file.buffer,
            req.file.originalname,
            env.imports.maxUrls
          );
          sourceType = parsed.sourceType;
          rows = parsed.rows;
          fileName = req.file.originalname;
        } else {
          const parsed = parseJsonRows(req.body);
          sourceType = parsed.sourceType;
          rows = parsed.rows;
        }

        const defaults = {
          date: req.body?.defaultDate || req.body?.date || "",
          category: req.body?.defaultCategory || req.body?.category || "Reel",
          status: req.body?.defaultStatus || req.body?.status || "Published",
          member: req.body?.defaultMember || req.body?.member || "",
        };

        const job = await service.submitImport({
          clientId,
          reportId,
          sourceType,
          rows,
          fileName,
          defaults,
          organizationId,
        });

        res.status(202).json({ success: true, job });
      } catch (err) {
        next(err);
      }
    },

    async listJobs(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const jobs = await service.listImportJobs(
          req.params.clientId,
          req.params.reportId,
          { organizationId }
        );
        res.json({ success: true, jobs });
      } catch (err) {
        next(err);
      }
    },

    async getJob(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const job = await service.getImportJob(
          req.params.clientId,
          req.params.reportId,
          req.params.jobId,
          { organizationId }
        );
        res.json({ success: true, job });
      } catch (err) {
        next(err);
      }
    },

    async getFailures(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const result = await service.getFailedItems(
          req.params.clientId,
          req.params.reportId,
          req.params.jobId,
          {
            page: req.query.page,
            limit: req.query.limit,
            retryableOnly: req.query.retryableOnly === "true",
            includeResolved: req.query.includeResolved === "true",
            organizationId,
          }
        );
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async retryFailures(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const result = await service.retryFailedItems(
          req.params.clientId,
          req.params.reportId,
          req.params.jobId,
          {
            includeNonRetryable: req.body?.includeNonRetryable === true,
            organizationId,
          }
        );
        res.status(202).json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async cancelJob(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const job = await service.cancelImportJob(
          req.params.clientId,
          req.params.reportId,
          req.params.jobId,
          { organizationId }
        );
        res.json({ success: true, job });
      } catch (err) {
        next(err);
      }
    },
  };
}
