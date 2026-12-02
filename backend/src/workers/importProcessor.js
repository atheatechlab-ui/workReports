import { env } from "../config/env.js";
import { ImportJob } from "../models/ImportJob.js";
import { ImportJobItem } from "../models/ImportJobItem.js";
import { FailedImportItem } from "../models/FailedImportItem.js";
import { WorkEntry } from "../models/WorkEntry.js";
import {
  classifyAxiosOrMetaError,
  metaApiService as defaultMetaService,
} from "../services/metaApiService.js";
import {
  computeBackoffMs,
  runWithConcurrency,
  sleep,
} from "../utils/rateLimiter.js";

function normalizeCategory(raw, fallback = "Reel") {
  if (!raw) return fallback === "Static Post" ? "Static Post" : "Reel";
  const lower = String(raw).trim().toLowerCase();
  if (lower.includes("reel") || lower.includes("video")) return "Reel";
  if (lower.includes("static") || lower.includes("post") || lower.includes("image")) {
    return "Static Post";
  }
  return fallback === "Static Post" ? "Static Post" : "Reel";
}

function normalizeStatus(raw, fallback = "Published") {
  const allowed = ["Published", "Approved", "In Review", "Scheduled", "Completed"];
  if (!raw) return allowed.includes(fallback) ? fallback : "Published";
  const matched = allowed.find(
    (item) => item.toLowerCase() === String(raw).trim().toLowerCase()
  );
  return matched || (allowed.includes(fallback) ? fallback : "Published");
}

function resolveDateString(raw, fallbackDate) {
  if (raw) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(raw).trim())) {
      return String(raw).trim();
    }
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().slice(0, 10);
    }
  }
  return fallbackDate || new Date().toISOString().slice(0, 10);
}

/**
 * Reconciles pending ImportJobItems that may already exist in WorkEntry
 * (e.g. if an earlier server process stopped between WorkEntry.bulkWrite and ImportJobItem.bulkWrite).
 * Prevents duplicate processing when resuming interrupted jobs on startup.
 */
export async function reconcilePendingItemsWithWorkEntries(job, models) {
  const CHUNK_SIZE = 2000;
  const pendingItems = await models.ImportJobItem.find({
    jobId: job._id,
    state: "pending",
  })
    .select("_id normalizedUrl")
    .lean();

  if (pendingItems.length === 0) return 0;

  const existingNormalized = new Set();
  const urls = pendingItems.map((p) => p.normalizedUrl);

  for (let i = 0; i < urls.length; i += CHUNK_SIZE) {
    const chunk = urls.slice(i, i + CHUNK_SIZE);
    const existing = await models.WorkEntry.find({
      reportId: job.reportId,
      normalizedUrl: { $in: chunk },
    })
      .select("normalizedUrl")
      .lean();
    for (const doc of existing) {
      existingNormalized.add(doc.normalizedUrl);
    }
  }

  const alreadySavedIds = pendingItems
    .filter((p) => existingNormalized.has(p.normalizedUrl))
    .map((p) => p._id);

  if (alreadySavedIds.length > 0) {
    for (let i = 0; i < alreadySavedIds.length; i += CHUNK_SIZE) {
      await models.ImportJobItem.updateMany(
        { _id: { $in: alreadySavedIds.slice(i, i + CHUNK_SIZE) } },
        { $set: { state: "duplicate" } }
      );
    }
    await syncJobCounters(job._id, models);
  }

  return alreadySavedIds.length;
}

/**
 * Processes a MongoDB-persisted ImportJob asynchronously in controlled batches.
 * Saves successful WorkEntry rows via bulkWrite and persists per-item failures.
 */
export async function processImportJob(jobId, options = {}) {
  const models = {
    ImportJob: options.ImportJob || ImportJob,
    ImportJobItem: options.ImportJobItem || ImportJobItem,
    FailedImportItem: options.FailedImportItem || FailedImportItem,
    WorkEntry: options.WorkEntry || WorkEntry,
  };

  const metaService = options.metaApiService || defaultMetaService;
  const batchSize = options.batchSize ?? env.imports.batchSize;
  const concurrency = options.concurrency ?? env.imports.workerConcurrency;
  const delayMs = options.delayMs ?? env.imports.metaRequestDelayMs;
  const maxRetries = options.maxRetries ?? env.imports.maxRetries;
  const baseBackoffMs = options.baseBackoffMs ?? 500;
  const shouldStop = options.shouldStop || (() => false);

  const job = await models.ImportJob.findById(jobId);
  if (!job) {
    throw new Error(`ImportJob ${jobId} not found`);
  }

  if (job.cancelRequested) {
    await cancelRemainingPendingItems(job, models);
    return models.ImportJob.findById(jobId);
  }

  // Reconcile any items already written before an unexpected shutdown
  await reconcilePendingItemsWithWorkEntries(job, models);

  await models.ImportJob.updateOne(
    { _id: job._id },
    {
      $set: {
        status: "processing",
        startedAt: job.startedAt || new Date(),
        finishedAt: null,
        errorMessage: "",
      },
    }
  );

  // Process pending items in bounded batches until exhausted, cancelled, or shutting down
  while (true) {
    if (shouldStop()) {
      // Leave remaining pending items untouched in MongoDB so next startup resumes cleanly
      await syncJobCounters(job._id, models);
      return models.ImportJob.findById(job._id);
    }

    const latestJob = await models.ImportJob.findById(job._id).lean();
    if (!latestJob) break;

    if (latestJob.cancelRequested) {
      await cancelRemainingPendingItems(latestJob, models);
      return models.ImportJob.findById(job._id);
    }

    const pendingBatch = await models.ImportJobItem.find({
      jobId: job._id,
      state: "pending",
    })
      .sort({ rowIndex: 1 })
      .limit(batchSize)
      .lean();

    if (pendingBatch.length === 0) {
      break;
    }

    const batchResults = await runWithConcurrency(
      pendingBatch,
      concurrency,
      async (item) => {
        let attempt = Number(item.attempts || 0);
        let lastErr = null;

        for (let tryIdx = 1; tryIdx <= maxRetries; tryIdx += 1) {
          attempt += 1;
          try {
            const fetched = await metaService.fetchPostMetrics({
              normalizedUrl: item.normalizedUrl,
              platform: item.platform,
              inferredCategory: item.overrides?.category || item.inferredCategory,
              pageName: item.overrides?.page || "",
              pagePostId: "",
            });

            return {
              outcome: "succeeded",
              item,
              attempts: attempt,
              fetched,
            };
          } catch (err) {
            const classified = classifyAxiosOrMetaError(err);
            lastErr = classified;

            if (!classified.retryable || tryIdx >= maxRetries || shouldStop()) {
              return {
                outcome: "failed",
                item,
                attempts: attempt,
                errorCode: classified.code,
                errorMessage: classified.message,
                retryable: Boolean(classified.retryable),
              };
            }

            if (baseBackoffMs > 0) {
              await sleep(computeBackoffMs(tryIdx, baseBackoffMs));
            }
          }
        }

        return {
          outcome: "failed",
          item,
          attempts: attempt,
          errorCode: lastErr?.code || "UNKNOWN_ERROR",
          errorMessage: lastErr?.message || "Import item failed",
          retryable: Boolean(lastErr?.retryable),
        };
      },
      delayMs
    );

    const succeededResults = batchResults.filter((r) => r.outcome === "succeeded");
    const failedResults = batchResults.filter((r) => r.outcome === "failed");

    if (succeededResults.length > 0) {
      const workOps = succeededResults.map(({ item, fetched }) => {
        const resolvedDate = resolveDateString(
          item.overrides?.date,
          latestJob.defaults?.date
        );
        const resolvedCategory = normalizeCategory(
          item.overrides?.category || fetched.category || item.inferredCategory,
          latestJob.defaults?.category
        );
        const resolvedStatus = normalizeStatus(
          item.overrides?.status,
          latestJob.defaults?.status
        );
        const resolvedMember =
          item.overrides?.member ||
          latestJob.defaults?.member ||
          "Account Team";

        return {
          updateOne: {
            filter: {
              reportId: latestJob.reportId,
              normalizedUrl: item.normalizedUrl,
            },
            update: {
              $setOnInsert: {
                clientId: latestJob.clientId,
                reportId: latestJob.reportId,
                importJobId: latestJob._id,
                postUrl: item.originalUrl,
                normalizedUrl: item.normalizedUrl,
                platform: item.platform,
                deliverable:
                  item.overrides?.deliverable || fetched.deliverable || item.originalUrl,
                caption: fetched.caption || "",
                thumbnail: fetched.thumbnail || "",
                date: resolvedDate,
                category: resolvedCategory,
                member: resolvedMember,
                pagePostId: fetched.pagePostId || "",
                page: item.overrides?.page || fetched.page || "",
                views: typeof fetched.views === "number" ? fetched.views : null,
                likes: typeof fetched.likes === "number" ? fetched.likes : null,
                shares: typeof fetched.shares === "number" ? fetched.shares : null,
                comments:
                  typeof fetched.comments === "number" ? fetched.comments : null,
                status: resolvedStatus,
                metricStatus: fetched.metricStatus || "unavailable",
                metricDetails: fetched.metricDetails || {},
                dataSource: fetched.dataSource || "Meta Graph API",
                fetchedAt: fetched.fetchedAt || new Date(),
                lastUpdatedAt: fetched.lastUpdatedAt || new Date(),
              },
            },
            upsert: true,
          },
        };
      });

      await models.WorkEntry.bulkWrite(workOps, { ordered: false });
    }

    const itemOps = [];
    for (const res of succeededResults) {
      itemOps.push({
        updateOne: {
          filter: { _id: res.item._id },
          update: {
            $set: {
              state: "succeeded",
              attempts: res.attempts,
              errorCode: "",
              errorMessage: "",
              retryable: false,
            },
          },
        },
      });
    }
    for (const res of failedResults) {
      itemOps.push({
        updateOne: {
          filter: { _id: res.item._id },
          update: {
            $set: {
              state: "failed",
              attempts: res.attempts,
              errorCode: res.errorCode,
              errorMessage: res.errorMessage,
              retryable: res.retryable,
            },
          },
        },
      });
    }
    if (itemOps.length > 0) {
      await models.ImportJobItem.bulkWrite(itemOps, { ordered: false });
    }

    if (succeededResults.length > 0) {
      await models.FailedImportItem.updateMany(
        {
          jobId: latestJob._id,
          jobItemId: { $in: succeededResults.map((r) => r.item._id) },
        },
        { $set: { resolved: true } }
      );
    }

    if (failedResults.length > 0) {
      const failOps = failedResults.map((res) => ({
        updateOne: {
          filter: {
            jobId: latestJob._id,
            jobItemId: res.item._id,
          },
          update: {
            $set: {
              clientId: latestJob.clientId,
              reportId: latestJob.reportId,
              rowIndex: res.item.rowIndex,
              originalUrl: res.item.originalUrl,
              normalizedUrl: res.item.normalizedUrl,
              errorCode: res.errorCode,
              errorMessage: res.errorMessage,
              retryable: res.retryable,
              attempts: res.attempts,
              resolved: false,
            },
          },
          upsert: true,
        },
      }));
      await models.FailedImportItem.bulkWrite(failOps, { ordered: false });
    }

    await syncJobCounters(latestJob._id, models);
  }

  return syncJobCounters(job._id, models, { finalize: true });
}

async function cancelRemainingPendingItems(job, models) {
  await models.ImportJobItem.updateMany(
    { jobId: job._id, state: "pending" },
    { $set: { state: "cancelled" } }
  );
  return syncJobCounters(job._id, models, { finalize: true, cancelled: true });
}

export async function syncJobCounters(
  jobId,
  models = { ImportJob, ImportJobItem },
  { finalize = false, cancelled = false } = {}
) {
  const [job, grouped] = await Promise.all([
    models.ImportJob.findById(jobId).lean(),
    models.ImportJobItem.aggregate([
      { $match: { jobId } },
      { $group: { _id: "$state", count: { $sum: 1 } } },
    ]),
  ]);

  if (!job) return null;

  const counts = {
    pending: 0,
    succeeded: 0,
    failed: 0,
    duplicate: 0,
    cancelled: 0,
  };

  for (const row of grouped) {
    if (row._id in counts) {
      counts[row._id] = row.count;
    }
  }

  const totalDuplicates = (job.upfrontDuplicates || 0) + counts.duplicate;
  const totalFailed = (job.upfrontFailed || 0) + counts.failed;
  const processed =
    totalDuplicates + counts.succeeded + totalFailed + counts.cancelled;

  const updateFields = {
    successful: counts.succeeded,
    failed: totalFailed,
    duplicate: totalDuplicates,
    pending: counts.pending,
    cancelled: counts.cancelled,
    processed,
  };

  if (finalize) {
    updateFields.finishedAt = new Date();
    if (cancelled || job.cancelRequested || counts.cancelled > 0) {
      updateFields.status = "cancelled";
    } else if (totalFailed > 0 && counts.succeeded === 0 && totalDuplicates === 0) {
      updateFields.status = "failed";
    } else if (totalFailed > 0) {
      updateFields.status = "completed_with_errors";
    } else {
      updateFields.status = "completed";
    }
  }

  return models.ImportJob.findByIdAndUpdate(
    jobId,
    { $set: updateFields },
    { new: true }
  );
}
