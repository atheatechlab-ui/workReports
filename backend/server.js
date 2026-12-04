import { env } from "./src/config/env.js";
import { connectDB, disconnectDB } from "./src/config/db.js";
import {
  resumeInterruptedImportJobs,
  startImportWorker,
  stopImportWorker,
} from "./src/workers/importWorker.js";
import { createApp } from "./src/app.js";

export const app = createApp();
export default function handler(req, res) {
  return app(req, res);
}

let serverInstance = null;
let isShuttingDown = false;

async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[WorkReports API] Received ${signal}, shutting down cleanly...`);
  try {
    await stopImportWorker();
    if (serverInstance) {
      await new Promise((resolve) => serverInstance.close(resolve));
      serverInstance = null;
    }
    await disconnectDB();
  } catch (err) {
    console.warn(`[WorkReports API] Shutdown warning: ${err.message}`);
  }
}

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

  process.once("SIGINT", () => {
    gracefulShutdown("SIGINT").finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    gracefulShutdown("SIGTERM").finally(() => process.exit(0));
  });

  return serverInstance;
}

const isServerless = Boolean(
  process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
);
const isTestEnv = process.env.NODE_ENV === "test";

if (!isServerless && !isTestEnv) {
  startServer();
}
