import path from "path";
import { fileURLToPath } from "url";
import { connectDB, disconnectDB } from "./src/config/db.js";
import { env, isTestRuntime } from "./src/config/env.js";
import { ImportJob as ImportJobModel } from "./src/models/ImportJob.js";
import { ImportJobItem as ImportJobItemModel } from "./src/models/ImportJobItem.js";
import { FailedImportItem as FailedImportItemModel } from "./src/models/FailedImportItem.js";
import { WorkEntry as WorkEntryModel } from "./src/models/WorkEntry.js";
import { processImportJob, syncJobCounters } from "./src/workers/importProcessor.js";
import { reportService } from "./src/services/reportService.js";

export const DEFAULT_POLL_INTERVAL_MS = 3000;

function parsePollInterval(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 100 ? parsed : DEFAULT_POLL_INTERVAL_MS;
}

function getDefaultModels() {
  return {
    ImportJob: ImportJobModel,
    ImportJobItem: ImportJobItemModel,
    FailedImportItem: FailedImportItemModel,
    WorkEntry: WorkEntryModel,
  };
}

/**
 * Atomically claims the oldest eligible queued import job so concurrent workers
 * cannot double-process the same job.
 */
export async function claimNextQueuedJob(models = getDefaultModels()) {
  const ImportJob = models.ImportJob || ImportJobModel;
  return ImportJob.findOneAndUpdate(
    {
      status: "queued",
      cancelRequested: { $ne: true },
    },
    {
      $set: {
        status: "processing",
        startedAt: new Date(),
      },
    },
    {
      sort: { createdAt: 1 },
      returnDocument: "after",
    }
  );
}

/**
 * Finds interrupted in-flight jobs left in "processing" state as well as any
 * non-cancelled jobs that were prematurely finalized while ImportJobItem rows
 * still remain in state: "pending", sorted oldest-first.
 */
export async function findInterruptedJobs(models = getDefaultModels()) {
  const ImportJob = models.ImportJob || ImportJobModel;
  const ImportJobItem = models.ImportJobItem || ImportJobItemModel;

  const processingQuery = ImportJob.find({
    status: "processing",
    cancelRequested: { $ne: true },
  });
  const processingJobs =
    (typeof processingQuery?.sort === "function"
      ? await processingQuery.sort({ createdAt: 1 })
      : await processingQuery) || [];

  let pendingJobIds = [];
  if (typeof ImportJobItem?.distinct === "function") {
    pendingJobIds = await ImportJobItem.distinct("jobId", { state: "pending" });
  } else if (typeof ImportJobItem?.find === "function") {
    const pendingQuery = ImportJobItem.find({ state: "pending" });
    const pendingDocs =
      typeof pendingQuery?.select === "function"
        ? await pendingQuery.select("jobId")
        : await pendingQuery;
    pendingJobIds = (pendingDocs || []).map((doc) => doc.jobId).filter(Boolean);
  }

  let orphanedJobs = [];
  if (pendingJobIds.length > 0) {
    const orphanQuery = ImportJob.find({
      _id: { $in: pendingJobIds },
      status: {
        $in: ["processing", "completed", "completed_with_errors", "failed"],
      },
      cancelRequested: { $ne: true },
    });
    orphanedJobs =
      (typeof orphanQuery?.sort === "function"
        ? await orphanQuery.sort({ createdAt: 1 })
        : await orphanQuery) || [];
  }

  const byId = new Map();
  for (const job of [...processingJobs, ...orphanedJobs]) {
    if (job?._id) {
      byId.set(String(job._id), job);
    }
  }

  return Array.from(byId.values()).sort(
    (a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0)
  );
}

async function markUnexpectedJobFailure(models, jobId, err, logger) {
  const ImportJob = models.ImportJob || ImportJobModel;
  const message = err?.message || "Worker job processing failed";
  try {
    const synced = await syncJobCounters(jobId, models, { finalize: false });
    if (synced && synced.pending > 0) {
      await ImportJob.updateOne(
        { _id: jobId },
        {
          $set: {
            status: "queued",
            finishedAt: null,
            errorMessage: message,
            error: message,
          },
        }
      );
      return;
    }

    await ImportJob.updateOne(
      { _id: jobId, status: { $in: ["processing", "queued"] } },
      {
        $set: {
          status: "failed",
          finishedAt: new Date(),
          errorMessage: message,
          error: message,
        },
      }
    );
  } catch (updateErr) {
    logger.error(
      `[Worker] Failed updating error state for job ${jobId}:`,
      updateErr?.message || updateErr
    );
  }
}

async function executeClaimedJob(job, { models, processJob, shouldStop, isRecovery, logger }) {
  const label = isRecovery ? "Recovering interrupted" : "Processing";
  logger.log(`[Worker] ${label} import job ${job._id}`);
  try {
    await processJob(job._id, {
      ...models,
      shouldStop,
      isRecovery,
    });
    logger.log(`[Worker] Finished pass for import job ${job._id}`);
  } catch (err) {
    logger.error(
      `[Worker] Error processing import job ${job._id}:`,
      err?.message || err
    );
    await markUnexpectedJobFailure(models, job._id, err, logger);
  }
}

/**
 * Processes interrupted jobs (when recover=true) and drains eligible queued jobs
 * one by one until none remain or shouldStop() returns true.
 */
export async function runWorkerPass({
  models = getDefaultModels(),
  processJob = processImportJob,
  shouldStop = () => false,
  recover = false,
  logger = console,
} = {}) {
  const ImportJob = models.ImportJob || ImportJobModel;
  let processedJobs = 0;

  if (recover && !shouldStop()) {
    const interrupted = await findInterruptedJobs(models);
    for (const job of interrupted || []) {
      if (shouldStop()) break;
      const claimedRecovery = await ImportJob.findOneAndUpdate(
        {
          _id: job._id,
          status: {
            $in: ["processing", "completed", "completed_with_errors", "failed"],
          },
          cancelRequested: { $ne: true },
        },
        {
          $set: {
            status: "processing",
            finishedAt: null,
            startedAt: job.startedAt || new Date(),
          },
        },
        { returnDocument: "after" }
      );
      if (!claimedRecovery) continue;

      await executeClaimedJob(claimedRecovery, {
        models,
        processJob,
        shouldStop,
        isRecovery: true,
        logger,
      });
      processedJobs += 1;
    }
  }

  while (!shouldStop()) {
    const claimed = await claimNextQueuedJob(models);
    if (!claimed) break;

    await executeClaimedJob(claimed, {
      models,
      processJob,
      shouldStop,
      isRecovery: false,
      logger,
    });
    processedJobs += 1;
  }

  return processedJobs;
}

/**
 * Creates a lifecycle-managed standalone worker loop for persistent background
 * worker hosts (e.g. Render Background Worker).
 */
export function createStandaloneWorker({
  connect = connectDB,
  disconnect = disconnectDB,
  models = getDefaultModels(),
  processJob = processImportJob,
  pollIntervalMs = parsePollInterval(process.env.WORKER_POLL_INTERVAL_MS),
  syncViews = isTestRuntime()
    ? null
    : () => reportService.runAutomaticViewsSyncCycle({ ownerTag: `worker-${process.pid}` }),
  viewsSyncIntervalMs = (env.viewsSync?.intervalMinutes ?? 7) * 60 * 1000,
  logger = console,
} = {}) {
  let started = false;
  let stopping = false;
  let loopPromise = null;
  let sleepTimer = null;
  let sleepResolve = null;
  let lastViewsSyncAt = 0;

  const shouldStop = () => stopping;

  function interruptibleSleep(ms) {
    if (stopping) return Promise.resolve();
    return new Promise((resolve) => {
      sleepResolve = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        sleepResolve = null;
        resolve();
      }, ms);
    });
  }

  async function runLoop() {
    let recover = true;
    while (!stopping) {
      try {
        await runWorkerPass({
          models,
          processJob,
          shouldStop,
          recover,
          logger,
        });
        recover = false;

        if (
          !stopping &&
          typeof syncViews === "function" &&
          viewsSyncIntervalMs > 0 &&
          Date.now() - lastViewsSyncAt >= viewsSyncIntervalMs
        ) {
          lastViewsSyncAt = Date.now();
          await syncViews();
        }
      } catch (err) {
        logger.error("[Worker] Poll cycle error:", err?.message || err);
      }

      if (stopping) break;
      await interruptibleSleep(pollIntervalMs);
    }
  }

  return {
    async start() {
      if (started) return;
      started = true;
      await connect();
      logger.log(`[Worker] Connected to MongoDB. Polling every ${pollIntervalMs}ms.`);
      loopPromise = runLoop();
      return loopPromise;
    },

    async stop(signal = "SIGTERM") {
      if (stopping) {
        await loopPromise;
        return;
      }
      stopping = true;
      logger.log(`[Worker] Received ${signal}, finishing current work and shutting down...`);
      if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
      }
      if (sleepResolve) {
        const resolve = sleepResolve;
        sleepResolve = null;
        resolve();
      }
      if (loopPromise) {
        await loopPromise;
      }
      await disconnect();
      logger.log("[Worker] Shutdown complete.");
    },

    isStopping() {
      return stopping;
    },
  };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

async function runCli() {
  const worker = createStandaloneWorker();

  let shutdownPromise = null;
  const handleSignal = (signal) => {
    if (!shutdownPromise) {
      shutdownPromise = worker
        .stop(signal)
        .then(() => process.exit(0))
        .catch((err) => {
          console.error("[Worker] Graceful shutdown error:", err?.message || err);
          process.exit(1);
        });
    }
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  try {
    await worker.start();
  } catch (err) {
    console.error("[Worker] Fatal startup error:", err?.message || err);
    try {
      await disconnectDB();
    } catch {
      // Ignore cleanup error during startup failure.
    }
    process.exit(1);
  }
}

if (isDirectExecution() && process.env.NODE_ENV !== "test") {
  runCli();
}
