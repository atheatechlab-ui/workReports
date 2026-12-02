import { env } from "./src/config/env.js";
import { connectDB, disconnectDB } from "./src/config/db.js";
import {
  resumeInterruptedImportJobs,
  startImportWorker,
  stopImportWorker,
} from "./src/workers/importWorker.js";
import { createApp } from "./src/app.js";

let serverInstance = null;
let isShuttingDown = false;

export function startServer() {
  if (serverInstance) {
    return serverInstance;
  }

  const app = createApp();

  // Start HTTP server immediately on port 5002
  serverInstance = app.listen(env.port, () => {
    console.log(
      `[WorkReports API] Server listening on http://127.0.0.1:${env.port}`
    );
  });

  // Initialize singleton MongoDB-backed background processor
  startImportWorker();

  // Connect MongoDB and safely resume any pending or interrupted import jobs
  connectDB()
    .then(async () => {
      try {
        await resumeInterruptedImportJobs();
      } catch (err) {
        console.warn(
          `[WorkReports] Resume interrupted jobs warning: ${err.message}`
        );
      }
    })
    .catch((err) => {
      console.warn(
        `[WorkReports API] Initial MongoDB connection warning: ${err.message}`
      );
    });

  async function shutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[WorkReports] Received ${signal}, shutting down gracefully...`);

    const closeHttp = new Promise((resolve) => {
      if (!serverInstance) return resolve();
      serverInstance.close(() => resolve());
      setTimeout(resolve, 2500);
    });

    await closeHttp;
    await stopImportWorker();
    await disconnectDB();
    serverInstance = null;
    process.exit(0);
  }

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  return serverInstance;
}

startServer();
