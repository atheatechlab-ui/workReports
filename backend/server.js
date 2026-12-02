import { env } from "./src/config/env.js";
import { connectDB, disconnectDB } from "./src/config/db.js";
import {
  resumeInterruptedImportJobs,
  startImportWorker,
  stopImportWorker,
} from "./src/workers/importWorker.js";
import { createApp } from "./src/app.js";

export const app = createApp();
export default app;

let serverInstance = null;
let isShuttingDown = false;

export function startServer() {
  if (serverInstance) return serverInstance;

  serverInstance = app.listen(env.port, () => {
    console.log(`[WorkReports API] Server listening on http://127.0.0.1:${env.port}`);
  });

  startImportWorker();

  connectDB()
    .then(async () => {
      try {
        await resumeInterruptedImportJobs();
      } catch (err) {
        console.warn(`[WorkReports] Resume interrupted jobs warning: ${err.message}`);
      }
    })
    .catch((err) => {
      console.warn(`[WorkReports API] Initial MongoDB connection warning: ${err.message}`);
    });

  // Keep your existing shutdown handlers here.
  return serverInstance;
}

if (process.env.NODE_ENV !== "production") {
  startServer();
}