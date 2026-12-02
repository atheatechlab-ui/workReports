import { notifyImportWorker } from "../workers/importWorker.js";

export function isServerlessRuntime() {
  return Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
}

/**
 * MongoDB-backed import queue dispatcher.
 * Import jobs & items are persisted in MongoDB prior to enqueueing.
 * - On persistent Node servers (local / Render / Railway / VM), notifies the in-process worker.
 * - On serverless runtimes (e.g. Vercel), avoids orphaned setImmediate loops after HTTP 202.
 */
export async function enqueueImportJob(jobId) {
  if (isServerlessRuntime()) {
    console.warn(
      `[ImportQueue] Serverless runtime detected; job ${jobId} persisted in MongoDB without an active long-lived worker.`
    );
    return { id: String(jobId), driver: "mongodb_deferred" };
  }

  setImmediate(() => {
    notifyImportWorker(String(jobId));
  });
  return { id: String(jobId), driver: "mongodb" };
}
