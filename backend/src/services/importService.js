import mongoose from "mongoose";
import { env } from "../config/env.js";
import { Client } from "../models/Client.js";
import { Report } from "../models/Report.js";
import { WorkEntry } from "../models/WorkEntry.js";
import { ImportJob } from "../models/ImportJob.js";
import { ImportJobItem } from "../models/ImportJobItem.js";
import { FailedImportItem } from "../models/FailedImportItem.js";
import { enqueueImportJob as defaultEnqueue } from "../queues/importQueue.js";
import { runWithConcurrency } from "../utils/rateLimiter.js";
import { normalizeSocialUrl } from "../utils/urlNormalizer.js";

function httpError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function assertValidObjectId(id, label = "ID") {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw httpError(`Invalid ${label}: "${id}"`, 400);
  }
}

function resolveOrganizationObjectId(organizationId) {
  if (organizationId === undefined) return null;
  const raw = String(organizationId || "").trim();
  if (!raw || !mongoose.Types.ObjectId.isValid(raw)) {
    throw httpError("Forbidden: valid organization membership required.", 403);
  }
  return new mongoose.Types.ObjectId(raw);
}

async function verifyScopedClientReport(
  ClientModel,
  ReportModel,
  clientId,
  reportId,
  organizationId
) {
  const orgObjId = resolveOrganizationObjectId(organizationId);
  const clientFilter = orgObjId
    ? { _id: clientId, organizationId: orgObjId }
    : { _id: clientId };
  const reportFilter = orgObjId
    ? { _id: reportId, clientId, organizationId: orgObjId }
    : { _id: reportId, clientId };

  const [client, report] = await Promise.all([
    ClientModel.findOne(clientFilter).lean(),
    ReportModel.findOne(reportFilter).lean(),
  ]);
  if (!client) throw httpError("Client not found", 404);
  if (!report) throw httpError("Report not found for this client", 404);
  return { client, report, orgObjId };
}

function serializeJob(jobDoc) {
  if (!jobDoc) return null;
  const obj = jobDoc.toObject ? jobDoc.toObject() : jobDoc;
  const total = obj.total || 0;
  const processed = obj.processed || 0;
  return {
    ...obj,
    id: String(obj._id),
    progressPercent:
      total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 100,
  };
}

export function createImportService(deps = {}) {
  const ClientModel = deps.Client || Client;
  const ReportModel = deps.Report || Report;
  const EntryModel = deps.WorkEntry || WorkEntry;
  const JobModel = deps.ImportJob || ImportJob;
  const JobItemModel = deps.ImportJobItem || ImportJobItem;
  const FailedModel = deps.FailedImportItem || FailedImportItem;
  const enqueueJob = deps.enqueueImportJob || defaultEnqueue;
  const maxUrls = deps.maxUrls ?? env.imports.maxUrls;

  return {
    async submitImport({
      clientId,
      reportId,
      sourceType,
      rows = [],
      fileName = "",
      defaults = {},
      organizationId,
    }) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");

      const { client, report, orgObjId } = await verifyScopedClientReport(
        ClientModel,
        ReportModel,
        clientId,
        reportId,
        organizationId
      );

      if (!Array.isArray(rows) || rows.length === 0) {
        throw httpError("At least one URL is required for import.", 400);
      }

      if (rows.length > maxUrls) {
        throw httpError(
          `Import exceeds maximum limit of ${maxUrls.toLocaleString("en-US")} URLs (received ${rows.length.toLocaleString("en-US")}).`,
          400
        );
      }

      const defaultDate =
        defaults.date || new Date().toISOString().slice(0, 10);
      const defaultCategory =
        defaults.category === "Static Post" ? "Static Post" : "Reel";
      const defaultStatus = defaults.status || "Published";
      const defaultMember = defaults.member || report.owner || "Account Team";

      const submitStartedMs = performance.now();

      // 1. Normalize URLs and detect in-batch duplicates & invalid links
      const seenNormalized = new Set();
      const candidateItems = [];
      const invalidRows = [];
      let inBatchDuplicates = 0;

      rows.forEach((rawRow, index) => {
        const rowObj =
          typeof rawRow === "string" ? { url: rawRow } : rawRow || {};
        const rowIndex = rowObj.rowIndex || index + 1;
        const norm = normalizeSocialUrl(rowObj.url);

        if (!norm.isValid) {
          invalidRows.push({
            rowIndex,
            originalUrl: String(rowObj.url || "").trim() || "(empty)",
            normalizedUrl: "",
            errorCode: norm.errorCode || "INVALID_URL",
            errorMessage: norm.error || "Invalid URL",
            retryable: false,
            attempts: 0,
            resolved: false,
          });
          return;
        }

        if (seenNormalized.has(norm.normalizedUrl)) {
          inBatchDuplicates += 1;
          return;
        }
        seenNormalized.add(norm.normalizedUrl);

        candidateItems.push({
          rowIndex,
          originalUrl: norm.originalUrl,
          normalizedUrl: norm.normalizedUrl,
          platform: norm.platform,
          inferredCategory: norm.inferredCategory,
          overrides: {
            date: rowObj.date || "",
            category: rowObj.category || "",
            status: rowObj.status || "",
            member: rowObj.member || "",
            deliverable: rowObj.deliverable || "",
            page: rowObj.page || norm.pageName || "",
          },
        });
      });

      // 2. Check existing WorkEntry URLs in this report in bounded parallel chunks
      const dedupStartedMs = performance.now();
      const existingNormalized = new Set();
      const CHUNK_SIZE = 2000;
      const normalizedList = candidateItems.map((c) => c.normalizedUrl);
      const dedupChunks = [];
      for (let i = 0; i < normalizedList.length; i += CHUNK_SIZE) {
        dedupChunks.push(normalizedList.slice(i, i + CHUNK_SIZE));
      }

      if (dedupChunks.length > 0) {
        await runWithConcurrency(
          dedupChunks,
          4,
          async (chunk) => {
            const existingDocs = await EntryModel.find({
              reportId: report._id,
              normalizedUrl: { $in: chunk },
            })
              .select("normalizedUrl")
              .lean();

            for (const doc of existingDocs) {
              existingNormalized.add(doc.normalizedUrl);
            }
          },
          0
        );
      }
      const dedupMs = Math.round(performance.now() - dedupStartedMs);

      let dbDuplicates = 0;
      const eligibleItems = [];
      for (const item of candidateItems) {
        if (existingNormalized.has(item.normalizedUrl)) {
          dbDuplicates += 1;
        } else {
          eligibleItems.push(item);
        }
      }

      const total = rows.length;
      const duplicate = inBatchDuplicates + dbDuplicates;
      const upfrontFailed = invalidRows.length;
      const pending = eligibleItems.length;
      const processed = duplicate + upfrontFailed;

      let initialStatus = "queued";
      if (pending === 0) {
        if (upfrontFailed > 0 && duplicate === 0) {
          initialStatus = "failed";
        } else if (upfrontFailed > 0) {
          initialStatus = "completed_with_errors";
        } else {
          initialStatus = "completed";
        }
      }

      // 3. Persist ImportJobItem and FailedImportItem docs BEFORE creating the ImportJob
      // as queued, so external polling workers never claim a job before its items exist.
      const insertStartedMs = performance.now();
      const jobId = new mongoose.Types.ObjectId();

      if (eligibleItems.length > 0) {
        const itemChunks = [];
        for (let i = 0; i < eligibleItems.length; i += CHUNK_SIZE) {
          itemChunks.push(
            eligibleItems.slice(i, i + CHUNK_SIZE).map((item) => ({
              ...item,
              jobId,
              clientId: client._id,
              reportId: report._id,
              state: "pending",
            }))
          );
        }
        await runWithConcurrency(
          itemChunks,
          3,
          async (chunk) => {
            await JobItemModel.insertMany(chunk, { ordered: false });
          },
          0
        );
      }

      if (invalidRows.length > 0) {
        const failChunks = [];
        for (let i = 0; i < invalidRows.length; i += CHUNK_SIZE) {
          failChunks.push(
            invalidRows.slice(i, i + CHUNK_SIZE).map((f) => ({
              ...f,
              jobId,
              clientId: client._id,
              reportId: report._id,
            }))
          );
        }
        await runWithConcurrency(
          failChunks,
          3,
          async (chunk) => {
            await FailedModel.insertMany(chunk, { ordered: false });
          },
          0
        );
      }

      // 4. Create ImportJob document only after all child items are safely committed
      let job;
      try {
        const resolvedOrgId = client.organizationId || orgObjId || null;
        job = await JobModel.create({
          _id: jobId,
          ...(resolvedOrgId ? { organizationId: resolvedOrgId } : {}),
          clientId: client._id,
          reportId: report._id,
          sourceType,
          fileName,
          defaults: {
            date: defaultDate,
            category: defaultCategory,
            status: defaultStatus,
            member: defaultMember,
          },
          status: initialStatus,
          total,
          processed,
          successful: 0,
          failed: upfrontFailed,
          duplicate,
          upfrontDuplicates: duplicate,
          upfrontFailed,
          pending,
          cancelled: 0,
          finishedAt: pending === 0 ? new Date() : null,
        });
      } catch (err) {
        await Promise.allSettled([
          JobItemModel.deleteMany({ jobId }),
          FailedModel.deleteMany({ jobId }),
        ]);
        throw err;
      }
      const insertMs = Math.round(performance.now() - insertStartedMs);

      // 5. Dispatch to MongoDB-backed background worker if any pending URLs remain
      if (pending > 0) {
        await enqueueJob(job._id);
      }

      const totalMs = Math.round(performance.now() - submitStartedMs);
      if (total >= 20) {
        console.log(
          `[ImportSubmit] job=${job._id} source=${sourceType} total=${total} pending=${pending} duplicate=${duplicate} upfrontFailed=${upfrontFailed} dedupMs=${dedupMs} insertMs=${insertMs} totalMs=${totalMs}`
        );
      }

      return serializeJob(job);
    },

    async listImportJobs(clientId, reportId, { organizationId } = {}) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");
      await verifyScopedClientReport(
        ClientModel,
        ReportModel,
        clientId,
        reportId,
        organizationId
      );
      const jobs = await JobModel.find({ clientId, reportId })
        .sort({ createdAt: -1 })
        .limit(25)
        .lean();
      return jobs.map(serializeJob);
    },

    async getImportJob(clientId, reportId, jobId, { organizationId } = {}) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");
      assertValidObjectId(jobId, "jobId");
      await verifyScopedClientReport(
        ClientModel,
        ReportModel,
        clientId,
        reportId,
        organizationId
      );

      const job = await JobModel.findOne({
        _id: jobId,
        clientId,
        reportId,
      }).lean();
      if (!job) throw httpError("Import job not found", 404);
      return serializeJob(job);
    },

    async getFailedItems(
      clientId,
      reportId,
      jobId,
      {
        page = 1,
        limit = 50,
        retryableOnly = false,
        includeResolved = false,
        organizationId,
      } = {}
    ) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");
      assertValidObjectId(jobId, "jobId");
      await verifyScopedClientReport(
        ClientModel,
        ReportModel,
        clientId,
        reportId,
        organizationId
      );

      const filter = { jobId, clientId, reportId };
      if (!includeResolved) filter.resolved = false;
      if (retryableOnly) filter.retryable = true;

      const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
      const safeLimit = Math.min(
        200,
        Math.max(1, Number.parseInt(limit, 10) || 50)
      );
      const skip = (safePage - 1) * safeLimit;

      const [items, total, retryableCount] = await Promise.all([
        FailedModel.find(filter)
          .sort({ rowIndex: 1 })
          .skip(skip)
          .limit(safeLimit)
          .lean(),
        FailedModel.countDocuments(filter),
        FailedModel.countDocuments({
          jobId,
          clientId,
          reportId,
          resolved: false,
          retryable: true,
        }),
      ]);

      return {
        items: items.map((item) => ({ ...item, id: String(item._id) })),
        retryableCount,
        pagination: {
          page: safePage,
          limit: safeLimit,
          total,
          totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        },
      };
    },

    async retryFailedItems(
      clientId,
      reportId,
      jobId,
      { includeNonRetryable = false, organizationId } = {}
    ) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");
      assertValidObjectId(jobId, "jobId");
      await verifyScopedClientReport(
        ClientModel,
        ReportModel,
        clientId,
        reportId,
        organizationId
      );

      const job = await JobModel.findOne({ _id: jobId, clientId, reportId });
      if (!job) throw httpError("Import job not found", 404);

      const failFilter = {
        jobId: job._id,
        clientId,
        reportId,
        resolved: false,
        jobItemId: { $ne: null },
      };
      if (!includeNonRetryable) {
        failFilter.retryable = true;
      }

      const eligibleFailures = await FailedModel.find(failFilter)
        .select("jobItemId")
        .lean();

      if (eligibleFailures.length === 0) {
        throw httpError("No eligible failed items found to retry.", 400);
      }

      const itemIds = eligibleFailures.map((f) => f.jobItemId);

      await JobItemModel.updateMany(
        { _id: { $in: itemIds }, jobId: job._id },
        {
          $set: {
            state: "pending",
            errorCode: "",
            errorMessage: "",
          },
        }
      );

      job.status = "queued";
      job.cancelRequested = false;
      job.finishedAt = null;
      job.pending = (job.pending || 0) + itemIds.length;
      job.failed = Math.max(0, (job.failed || 0) - itemIds.length);
      job.processed = Math.max(0, (job.processed || 0) - itemIds.length);
      await job.save();

      await enqueueJob(job._id);

      return {
        retriedCount: itemIds.length,
        job: serializeJob(job),
      };
    },

    async cancelImportJob(clientId, reportId, jobId, { organizationId } = {}) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");
      assertValidObjectId(jobId, "jobId");
      await verifyScopedClientReport(
        ClientModel,
        ReportModel,
        clientId,
        reportId,
        organizationId
      );

      const job = await JobModel.findOne({ _id: jobId, clientId, reportId });
      if (!job) throw httpError("Import job not found", 404);

      if (
        ["completed", "completed_with_errors", "failed", "cancelled"].includes(
          job.status
        )
      ) {
        return serializeJob(job);
      }

      job.cancelRequested = true;

      if (job.status === "queued") {
        const res = await JobItemModel.updateMany(
          { jobId: job._id, state: "pending" },
          { $set: { state: "cancelled" } }
        );
        const cancelledNow = res?.modifiedCount ?? 0;
        job.cancelled = (job.cancelled || 0) + cancelledNow;
        job.pending = 0;
        job.processed =
          (job.duplicate || 0) +
          (job.successful || 0) +
          (job.failed || 0) +
          job.cancelled;
        job.status = "cancelled";
        job.finishedAt = new Date();
      }

      await job.save();
      return serializeJob(job);
    },
  };
}

export const importService = createImportService();
