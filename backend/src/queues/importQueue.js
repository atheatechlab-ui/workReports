import { notifyImportWorker } from "../workers/importWorker.js";

/**
 * MongoDB-backed import queue dispatcher.
 * Import jobs & items are persisted in MongoDB prior to enqueueing;
 * this notifies the in-process background worker to drain the job asynchronously.
 */
export async function enqueueImportJob(jobId) {
  setImmediate(() => {
    notifyImportWorker(String(jobId));
  });
  return { id: String(jobId), driver: "mongodb" };
}
