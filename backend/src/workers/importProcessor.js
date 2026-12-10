import { env, isTestRuntime } from "../config/env.js";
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
  const urlChunks = [];
  for (let i = 0; i < urls.length; i += CHUNK_SIZE) {
    urlChunks.push(urls.slice(i, i + CHUNK_SIZE));
  }

  await runWithConcurrency(
    urlChunks,
    4,
    async (chunk) => {
      const existing = await models.WorkEntry.find({
        reportId: job.reportId,
        normalizedUrl: { $in: chunk },
      })
        .select("normalizedUrl")
        .lean();
      for (const doc of existing) {
        existingNormalized.add(doc.normalizedUrl);
      }
    },
    0
  );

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
 * Processes a MongoDB-persisted ImportJob asynchronously using a bounded sliding worker pool
 * and incremental chunked DB flushes without batch-wide waiting barriers.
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
  const concurrency = Math.max(
    1,
    Math.min(25, options.concurrency ?? env.imports.workerConcurrency)
  );
  const delayMs = options.delayMs ?? env.imports.metaRequestDelayMs;
  const maxRetries = options.maxRetries ?? env.imports.maxRetries;
  const baseBackoffMs = options.baseBackoffMs ?? 500;
  const flushThreshold = Math.max(10, options.flushSize ?? batchSize);
  const shouldStop = options.shouldStop || (() => false);

  const jobStartedMs = performance.now();
  const perfStats = {
    reconcileMs: 0,
    fetchTotalMs: 0,
    backoffMs: 0,
    retries: 0,
    dbWriteMs: 0,
    flushes: 0,
    processedItems: 0,
    graphCalls: 0,
    graphShortCircuits: 0,
    publicFallbacks: 0,
    mediaCacheHits: 0,
  };

  const job = await models.ImportJob.findById(jobId);
  if (!job) {
    throw new Error(`ImportJob ${jobId} not found`);
  }

  if (job.cancelRequested) {
    await cancelRemainingPendingItems(job, models);
    return models.ImportJob.findById(jobId);
  }

  // Only run WorkEntry reconciliation when recovering an already-started/interrupted job.
  // Fresh jobs were just deduplicated against WorkEntry by submitImport.
  const needsReconcile = Boolean(options.isRecovery || job.startedAt);
  if (needsReconcile) {
    const tRec = performance.now();
    await reconcilePendingItemsWithWorkEntries(job, models);
    perfStats.reconcileMs = Math.round(performance.now() - tRec);
  }

  const jobDefaults = job.defaults || {};
  let hasFailedItemsInJob =
    Boolean(options.isRecovery) ||
    (job.failed || 0) > (job.upfrontFailed || 0);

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

  // Bounded sliding worker pool state
  const claimedIds = new Set();
  let activeOrBufferedCount = 0;
  const pendingQueue = [];
  const completedBuffer = [];
  let refillPromise = null;
  let flushChain = Promise.resolve();
  let dbExhausted = false;
  let cancelDetected = false;
  let lastCancelCheckAt = 0;

  async function checkCancelRequested(force = false) {
    if (cancelDetected) return true;
    const now = Date.now();
    if (!force && now - lastCancelCheckAt < 1500) {
      return false;
    }
    lastCancelCheckAt = now;
    const latest = await models.ImportJob.findById(job._id)
      .select("cancelRequested")
      .lean();
    if (!latest || latest.cancelRequested) {
      cancelDetected = true;
      return true;
    }
    return false;
  }

  async function flushResults(batchResults) {
    if (batchResults.length === 0) return;
    const tDb = performance.now();

    const succeededResults = [];
    const failedResults = [];
    for (const r of batchResults) {
      if (r.outcome === "succeeded") succeededResults.push(r);
      else failedResults.push(r);
    }

    if (succeededResults.length > 0) {
      const workOps = succeededResults.map(({ item, fetched }) => {
        const resolvedDate = resolveDateString(
          item.overrides?.date,
          jobDefaults.date
        );
        const resolvedCategory = normalizeCategory(
          item.overrides?.category || fetched.category || item.inferredCategory,
          jobDefaults.category
        );
        const resolvedStatus = normalizeStatus(
          item.overrides?.status,
          jobDefaults.status
        );
        const resolvedMember =
          item.overrides?.member || jobDefaults.member || "Account Team";

        return {
          updateOne: {
            filter: {
              reportId: job.reportId,
              normalizedUrl: item.normalizedUrl,
            },
            update: {
              $setOnInsert: {
                clientId: job.clientId,
                reportId: job.reportId,
                importJobId: job._id,
                postUrl: item.originalUrl,
                normalizedUrl: item.normalizedUrl,
                canonicalUrl: fetched.canonicalUrl || "",
                platform: item.platform,
                deliverable:
                  item.overrides?.deliverable ||
                  fetched.deliverable ||
                  item.originalUrl,
                caption: fetched.caption || "",
                thumbnail: fetched.thumbnail || "",
                date: resolvedDate,
                category: resolvedCategory,
                member: resolvedMember,
                pagePostId: fetched.pagePostId || "",
                page: item.overrides?.page || fetched.page || "",
                views: typeof fetched.views === "number" ? fetched.views : null,
                likes: typeof fetched.likes === "number" ? fetched.likes : null,
                shares:
                  typeof fetched.shares === "number" ? fetched.shares : null,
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

    // Only update FailedImportItem resolution when prior failures exist in this job
    if (succeededResults.length > 0 && hasFailedItemsInJob) {
      await models.FailedImportItem.updateMany(
        {
          jobId: job._id,
          jobItemId: { $in: succeededResults.map((r) => r.item._id) },
        },
        { $set: { resolved: true } }
      );
    }

    if (failedResults.length > 0) {
      hasFailedItemsInJob = true;
      const failOps = failedResults.map((res) => ({
        updateOne: {
          filter: {
            jobId: job._id,
            jobItemId: res.item._id,
          },
          update: {
            $set: {
              clientId: job.clientId,
              reportId: job.reportId,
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

    // Atomic incremental counter update instead of scanning all ImportJobItems on every flush
    const succDelta = succeededResults.length;
    const failDelta = failedResults.length;
    const totalDelta = succDelta + failDelta;
    if (totalDelta > 0) {
      await models.ImportJob.findByIdAndUpdate(
        job._id,
        {
          $inc: {
            successful: succDelta,
            failed: failDelta,
            processed: totalDelta,
            pending: -totalDelta,
          },
        },
        { returnDocument: "after" }
      );
    }

    activeOrBufferedCount = Math.max(0, activeOrBufferedCount - batchResults.length);

    perfStats.flushes += 1;
    perfStats.processedItems += totalDelta;
    perfStats.dbWriteMs += Math.round(performance.now() - tDb);
  }

  function scheduleFlush(force = false) {
    if (completedBuffer.length === 0) return flushChain;
    if (!force && completedBuffer.length < flushThreshold) return flushChain;
    const snapshot = completedBuffer.splice(0, completedBuffer.length);
    flushChain = flushChain.then(() => flushResults(snapshot));
    return flushChain;
  }

  async function refillPendingQueue() {
    if (refillPromise) return refillPromise;
    refillPromise = (async () => {
      if (await checkCancelRequested()) {
        return;
      }

      const fetchLimit = batchSize + activeOrBufferedCount;
      const docs = await models.ImportJobItem.find({
        jobId: job._id,
        state: "pending",
      })
        .sort({ rowIndex: 1 })
        .limit(fetchLimit)
        .lean();

      let added = 0;
      for (const doc of docs) {
        const idStr = String(doc._id);
        if (!claimedIds.has(idStr)) {
          claimedIds.add(idStr);
          activeOrBufferedCount += 1;
          pendingQueue.push(doc);
          added += 1;
        }
      }
      dbExhausted = added === 0;
    })().finally(() => {
      refillPromise = null;
    });

    return refillPromise;
  }

  async function claimNextItem(checkStop = false) {
    while (true) {
      if (cancelDetected || (checkStop && shouldStop())) return null;
      if (pendingQueue.length > 0) {
        if (pendingQueue.length <= concurrency && !dbExhausted) {
          // Prefetch next chunk in background while workers keep processing
          void refillPendingQueue();
        }
        return pendingQueue.shift();
      }
      if (dbExhausted || shouldStop()) {
        return null;
      }
      await refillPendingQueue();
      if (pendingQueue.length === 0 && dbExhausted) {
        return null;
      }
    }
  }

  async function processSingleItem(item) {
    let attempt = Number(item.attempts || 0);
    let lastErr = null;

    for (let tryIdx = 1; tryIdx <= maxRetries; tryIdx += 1) {
      attempt += 1;
      const tFetch = performance.now();
      try {
        const fetched = await metaService.fetchPostMetrics({
          normalizedUrl: item.normalizedUrl,
          platform: item.platform,
          inferredCategory: item.overrides?.category || item.inferredCategory,
          pageName: item.overrides?.page || "",
          pagePostId: "",
          stats: perfStats,
        });
        perfStats.fetchTotalMs += performance.now() - tFetch;

        return {
          outcome: "succeeded",
          item,
          attempts: attempt,
          fetched,
        };
      } catch (err) {
        perfStats.fetchTotalMs += performance.now() - tFetch;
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

        perfStats.retries += 1;
        if (baseBackoffMs > 0) {
          const waitMs = computeBackoffMs(tryIdx, baseBackoffMs);
          perfStats.backoffMs += waitMs;
          await sleep(waitMs);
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
  }

  // Drain loop (handles edge case where items completed flushing during final pass)
  while (true) {
    if (shouldStop()) break;
    if (await checkCancelRequested(true)) break;

    dbExhausted = false;
    await refillPendingQueue();
    if (pendingQueue.length === 0) break;

    const workerCount = Math.min(
      concurrency,
      Math.max(1, pendingQueue.length || 1)
    );

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        let claimedAnyInWorker = false;
        while (true) {
          const item = await claimNextItem(claimedAnyInWorker);
          if (!item) break;
          claimedAnyInWorker = true;

          const result = await processSingleItem(item);
          completedBuffer.push(result);
          if (completedBuffer.length >= flushThreshold) {
            await scheduleFlush(true);
          }
          if (delayMs > 0 && !shouldStop() && !cancelDetected) {
            await sleep(delayMs);
          }
        }
      })
    );

    await scheduleFlush(true);
    await flushChain;

    if (shouldStop() || (await checkCancelRequested(true))) break;
  }

  await scheduleFlush(true);
  await flushChain;

  const elapsedMs = Math.max(1, Math.round(performance.now() - jobStartedMs));
  const itemsPerSec = Number(
    ((perfStats.processedItems * 1000) / elapsedMs).toFixed(2)
  );

  if (shouldStop()) {
    const paused = await syncJobCounters(job._id, models, { finalize: false });
    console.log(
      `[ImportJob] job=${job._id} status=paused processed=${perfStats.processedItems} elapsedMs=${elapsedMs} itemsPerSec=${itemsPerSec} reconcileMs=${perfStats.reconcileMs} dbWriteMs=${perfStats.dbWriteMs} retries=${perfStats.retries} shortCircuits=${perfStats.graphShortCircuits} cacheHits=${perfStats.mediaCacheHits}`
    );
    return paused;
  }

  if (cancelDetected) {
    const cancelledJob = await cancelRemainingPendingItems(job, models);
    console.log(
      `[ImportJob] job=${job._id} status=cancelled processed=${perfStats.processedItems} elapsedMs=${elapsedMs}`
    );
    return cancelledJob;
  }

  const finalized = await syncJobCounters(job._id, models, { finalize: true });
  if (perfStats.processedItems >= 10 || elapsedMs >= 1000) {
    console.log(
      `[ImportJob] job=${job._id} status=${finalized?.status} processed=${perfStats.processedItems}/${job.total} elapsedMs=${elapsedMs} itemsPerSec=${itemsPerSec} reconcileMs=${perfStats.reconcileMs} dbWriteMs=${perfStats.dbWriteMs} flushes=${perfStats.flushes} retries=${perfStats.retries} backoffMs=${perfStats.backoffMs} graphCalls=${perfStats.graphCalls} shortCircuits=${perfStats.graphShortCircuits} publicFallbacks=${perfStats.publicFallbacks} cacheHits=${perfStats.mediaCacheHits}`
    );
  }
  if (
    !isTestRuntime() &&
    finalized &&
    ["completed", "completed_with_errors"].includes(finalized.status) &&
    job.clientId &&
    job.reportId
  ) {
    import("../services/reportService.js")
      .then(({ reportService }) =>
        reportService.runAutomaticViewsSyncCycle({
          clientId: String(job.clientId),
          reportId: String(job.reportId),
          maxBatchesPerReport: 2,
          ownerTag: `post-import-${job._id}`,
        })
      )
      .catch((syncErr) => {
        console.warn(
          `[ImportJob] Post-import automatic views sync warning for report=${job.reportId}: ${syncErr?.message || syncErr}`
        );
      });
  }
  return finalized;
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
  const job = await models.ImportJob.findById(jobId).lean();
  if (!job) return null;

  // Match using job._id (ObjectId) rather than raw string jobId so aggregate() always matches.
  const grouped = await models.ImportJobItem.aggregate([
    { $match: { jobId: job._id } },
    { $group: { _id: "$state", count: { $sum: 1 } } },
  ]);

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
  const expectedItemDocs = Math.max(
    0,
    (job.total || 0) - (job.upfrontDuplicates || 0) - (job.upfrontFailed || 0)
  );
  const accountedItemDocs =
    counts.pending +
    counts.succeeded +
    counts.failed +
    counts.duplicate +
    counts.cancelled;
  const missingItemDocs =
    !cancelled &&
    !job.cancelRequested &&
    accountedItemDocs === 0 &&
    expectedItemDocs > 0
      ? expectedItemDocs
      : 0;
  const effectivePending = Math.max(counts.pending, missingItemDocs);
  const processed =
    totalDuplicates + counts.succeeded + totalFailed + counts.cancelled;

  const updateFields = {
    successful: counts.succeeded,
    failed: totalFailed,
    duplicate: totalDuplicates,
    pending: effectivePending,
    cancelled: counts.cancelled,
    processed,
  };

  if (finalize) {
    if (cancelled || job.cancelRequested || counts.cancelled > 0) {
      updateFields.status = "cancelled";
      updateFields.finishedAt = new Date();
    } else if (effectivePending > 0) {
      // Never mark a job completed/failed while any items remain pending.
      // Return it to "queued" so the worker picks up and processes the remaining items.
      updateFields.status = "queued";
      updateFields.finishedAt = null;
    } else if (totalFailed > 0 && counts.succeeded === 0 && totalDuplicates === 0) {
      updateFields.status = "failed";
      updateFields.finishedAt = new Date();
    } else if (totalFailed > 0) {
      updateFields.status = "completed_with_errors";
      updateFields.finishedAt = new Date();
    } else {
      updateFields.status = "completed";
      updateFields.finishedAt = new Date();
    }
  }

  return models.ImportJob.findByIdAndUpdate(
    job._id,
    { $set: updateFields },
    { returnDocument: "after" }
  );
}
