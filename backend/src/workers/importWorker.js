import { env, isTestRuntime } from "../config/env.js";
import { isDBConnected } from "../config/db.js";
import { ImportJob } from "../models/ImportJob.js";
import { ImportJobItem } from "../models/ImportJobItem.js";
import { processImportJob } from "./importProcessor.js";
import { reportService } from "../services/reportService.js";

/**
 * Singleton MongoDB-backed background import processor.
 * Processes queued/interrupted ImportJob records sequentially in bounded batches
 * without requiring Redis or a separate worker process.
 */
class MongoImportWorker {
  constructor() {
    this.initialized = false;
    this.stopping = false;
    this.isProcessingLoop = false;
    this.activeJobId = null;
    this.activePromise = null;
    this.pendingQueue = [];
    this.queuedSet = new Set();
    this.viewsSyncTimer = null;
    this.viewsSyncInitialTimer = null;
    this.viewsSyncRunning = false;
    this.lastViewsSyncAt = null;
    this.lastViewsSyncSummary = null;
  }

  async runAutomaticViewsSyncPass() {
    if (this.stopping || this.viewsSyncRunning || !isDBConnected()) {
      return null;
    }
    this.viewsSyncRunning = true;
    try {
      const summary = await reportService.runAutomaticViewsSyncCycle({
        ownerTag: `in-process-${process.pid}`,
      });
      this.lastViewsSyncAt = new Date().toISOString();
      this.lastViewsSyncSummary = {
        reportsSynced: summary.reportsSynced,
        processed: summary.processed,
        updatedCount: summary.updatedCount,
        apifyResolvedCount: summary.apifyResolvedCount,
        failedCount: summary.failedCount,
      };
      return summary;
    } catch (err) {
      console.warn(
        `[ImportWorker] Automatic views sync cycle warning: ${err?.message || err}`
      );
      return null;
    } finally {
      this.viewsSyncRunning = false;
    }
  }

  start() {
    if (this.initialized) {
      return { alreadyInitialized: true };
    }
    this.initialized = true;
    this.stopping = false;
    console.log("[ImportWorker] MongoDB background import processor initialized.");

    const isServerless = Boolean(
      process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
    );
    const intervalMinutes = env.viewsSync?.intervalMinutes ?? 7;
    if (
      !isServerless &&
      !isTestRuntime() &&
      intervalMinutes > 0
    ) {
      const intervalMs = intervalMinutes * 60 * 1000;
      this.viewsSyncInitialTimer = setTimeout(() => {
        this.viewsSyncInitialTimer = null;
        this.runAutomaticViewsSyncPass();
      }, 15000);
      if (typeof this.viewsSyncInitialTimer.unref === "function") {
        this.viewsSyncInitialTimer.unref();
      }

      this.viewsSyncTimer = setInterval(() => {
        this.runAutomaticViewsSyncPass();
      }, intervalMs);
      if (typeof this.viewsSyncTimer.unref === "function") {
        this.viewsSyncTimer.unref();
      }
      console.log(
        `[ImportWorker] Automatic views sync scheduler active (every ${intervalMinutes}m).`
      );
    }

    return { alreadyInitialized: false };
  }

  enqueue(jobId) {
    if (this.stopping) return;
    const id = String(jobId);
    if (!this.queuedSet.has(id) && this.activeJobId !== id) {
      this.queuedSet.add(id);
      this.pendingQueue.push(id);
    }
    if (!this.isProcessingLoop) {
      this.activePromise = this._drainQueue();
    }
  }

  async resumeInterruptedJobs(
    ImportJobModel = ImportJob,
    processorFn = processImportJob,
    ImportJobItemModel = ImportJobItem
  ) {
    if (this.stopping) return [];
    const activeInterrupted = await ImportJobModel.find({
      status: { $in: ["queued", "processing"] },
      cancelRequested: { $ne: true },
    })
      .sort({ createdAt: 1 })
      .select("_id createdAt")
      .lean();

    let pendingJobIds = [];
    if (typeof ImportJobItemModel?.distinct === "function") {
      pendingJobIds = await ImportJobItemModel.distinct("jobId", { state: "pending" });
    } else if (typeof ImportJobItemModel?.find === "function") {
      const docs = await ImportJobItemModel.find({ state: "pending" })
        .select("jobId")
        .lean();
      pendingJobIds = (docs || []).map((d) => d.jobId).filter(Boolean);
    }

    let orphaned = [];
    if (pendingJobIds.length > 0) {
      orphaned = await ImportJobModel.find({
        _id: { $in: pendingJobIds },
        status: {
          $in: ["queued", "processing", "completed", "completed_with_errors", "failed"],
        },
        cancelRequested: { $ne: true },
      })
        .sort({ createdAt: 1 })
        .select("_id createdAt")
        .lean();
    }

    const byId = new Map();
    for (const job of [...activeInterrupted, ...orphaned]) {
      byId.set(String(job._id), job);
    }
    const interrupted = Array.from(byId.values()).sort(
      (a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0)
    );

    if (interrupted.length > 0) {
      console.log(
        `[ImportWorker] Resuming ${interrupted.length} pending/interrupted import job(s) from MongoDB...`
      );
      for (const job of interrupted) {
        this.enqueueWithProcessor(String(job._id), (id, opts) =>
          processorFn(id, { ...opts, isRecovery: true })
        );
      }
    }
    return interrupted.map((j) => String(j._id));
  }

  enqueueWithProcessor(jobId, processorFn = processImportJob) {
    if (this.stopping) return;
    this._customProcessor = processorFn;
    this.enqueue(jobId);
  }

  async _drainQueue() {
    if (this.isProcessingLoop) return;
    this.isProcessingLoop = true;

    try {
      while (!this.stopping && this.pendingQueue.length > 0) {
        const nextJobId = this.pendingQueue.shift();
        this.queuedSet.delete(nextJobId);
        this.activeJobId = nextJobId;

        const runProcessor = this._customProcessor || processImportJob;
        try {
          await runProcessor(nextJobId, {
            shouldStop: () => this.stopping,
          });
        } catch (err) {
          console.error(
            `[ImportWorker] Error processing job ${nextJobId}:`,
            err.message
          );
        } finally {
          this.activeJobId = null;
        }
      }
    } finally {
      this.isProcessingLoop = false;
      this._customProcessor = null;
    }
  }

  getStatus() {
    const isServerless = Boolean(
      process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
    );
    return {
      initialized: this.initialized,
      running: this.isProcessingLoop,
      activeJobId: this.activeJobId,
      queuedCount: this.pendingQueue.length,
      viewsSyncActive: Boolean(this.viewsSyncTimer),
      viewsSyncRunning: this.viewsSyncRunning,
      lastViewsSyncAt: this.lastViewsSyncAt,
      lastViewsSyncSummary: this.lastViewsSyncSummary,
      mode: isServerless ? "serverless_external_worker_required" : "in_process",
    };
  }

  async stop(timeoutMs = 5000) {
    this.stopping = true;
    this.pendingQueue = [];
    this.queuedSet.clear();

    if (this.viewsSyncInitialTimer) {
      clearTimeout(this.viewsSyncInitialTimer);
      this.viewsSyncInitialTimer = null;
    }
    if (this.viewsSyncTimer) {
      clearInterval(this.viewsSyncTimer);
      this.viewsSyncTimer = null;
    }

    if (this.activePromise) {
      await Promise.race([
        this.activePromise,
        new Promise((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }
    this.initialized = false;
  }
}

const singletonWorker = new MongoImportWorker();

export function startImportWorker() {
  return singletonWorker.start();
}

export function notifyImportWorker(jobId) {
  if (!singletonWorker.initialized) {
    singletonWorker.start();
  }
  singletonWorker.enqueue(jobId);
}

export async function resumeInterruptedImportJobs(models = {}) {
  const jobItemModel =
    models.ImportJobItem !== undefined
      ? models.ImportJobItem
      : models.ImportJob
        ? null
        : ImportJobItem;
  return singletonWorker.resumeInterruptedJobs(
    models.ImportJob || ImportJob,
    models.processImportJob || processImportJob,
    jobItemModel
  );
}

export function getImportWorkerStatus() {
  return singletonWorker.getStatus();
}

export async function stopImportWorker() {
  return singletonWorker.stop();
}
