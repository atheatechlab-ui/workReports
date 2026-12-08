import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const backendEnvPath = path.resolve(__dirname, "../../.env");
if (fs.existsSync(backendEnvPath)) {
  dotenv.config({ path: backendEnvPath });
} else {
  dotenv.config();
}

function cleanSecret(value = "") {
  return String(value).trim().replace(/^["']|["']$/g, "");
}

function parsePositiveInt(value, fallback) {
  const num = Number.parseInt(value, 10);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function parseNonNegativeInt(value, fallback) {
  const num = Number.parseInt(value, 10);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

export function isTestRuntime() {
  return (
    process.env.NODE_ENV === "test" ||
    process.execArgv.includes("--test") ||
    Boolean(process.env.NODE_TEST_CONTEXT)
  );
}

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: parsePositiveInt(process.env.PORT, 5002),
  clientUrl:
    cleanSecret(process.env.CLIENT_URL) ||
    (process.env.NODE_ENV === "production" ? "" : "http://localhost:3002"),
  corsAllowedOrigins: String(process.env.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => cleanSecret(origin))
    .filter(Boolean),

  firebase: {
    projectId: cleanSecret(process.env.FIREBASE_PROJECT_ID),
    clientEmail: cleanSecret(process.env.FIREBASE_CLIENT_EMAIL),
    privateKey: cleanSecret(process.env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, "\n"),
    serviceAccountJson: cleanSecret(process.env.FIREBASE_SERVICE_ACCOUNT_JSON),
    superAdminEmails: String(
      process.env.SUPER_ADMIN_EMAILS || process.env.FIREBASE_SUPER_ADMIN_EMAILS || ""
    )
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
    superAdminUids: String(
      process.env.SUPER_ADMIN_UIDS || process.env.FIREBASE_SUPER_ADMIN_UIDS || ""
    )
      .split(",")
      .map((uid) => uid.trim())
      .filter(Boolean),
  },

  mongodbUri:
    cleanSecret(process.env.MONGODB_URI || process.env.MONGO_URI) ||
    "mongodb://127.0.0.1:27017/work_reports_crm",
  mongoMaxPoolSize: parsePositiveInt(process.env.MONGO_MAX_POOL_SIZE, 20),
  mongoMinPoolSize: parseNonNegativeInt(process.env.MONGO_MIN_POOL_SIZE, 0),

  meta: {
    appId: cleanSecret(process.env.META_APP_ID),
    appSecret: cleanSecret(process.env.META_APP_SECRET),
    accessToken: cleanSecret(
      process.env.META_PAGE_ACCESS_TOKEN ||
        process.env.META_ACCESS_TOKEN ||
        process.env.INSTAGRAM_ACCESS_TOKEN
    ),
    apiVersion: cleanSecret(
      process.env.META_GRAPH_API_VERSION ||
        process.env.META_API_VERSION ||
        "v19.0"
    ),
    pageId: cleanSecret(process.env.META_PAGE_ID),
    instagramAccountId: cleanSecret(process.env.INSTAGRAM_ACCOUNT_ID),
    mockMode: process.env.META_MOCK_MODE === "true",
  },

  apify: {
    tokens: (() => {
      const primaryToken = cleanSecret(process.env.APIFY_TOKEN);
      const secondaryEnvName = process.env.APIFY_TOKEN_2
        ? "APIFY_TOKEN_2"
        : process.env.APIFY_TOKEN2
          ? "APIFY_TOKEN2"
          : process.env.APIFY_TOKEN1
            ? "APIFY_TOKEN1"
            : "APIFY_TOKEN_2";
      const secondaryToken = cleanSecret(
        process.env.APIFY_TOKEN_2 ||
          process.env.APIFY_TOKEN2 ||
          process.env.APIFY_TOKEN1
      );
      const entries = [];
      if (primaryToken) {
        entries.push({
          label: "primary",
          envName: "APIFY_TOKEN",
          token: primaryToken,
        });
      }
      if (secondaryToken && secondaryToken !== primaryToken) {
        entries.push({
          label: primaryToken ? "secondary" : "primary",
          envName: secondaryEnvName,
          token: secondaryToken,
        });
      }
      return entries;
    })(),
    actorId:
      cleanSecret(process.env.APIFY_ACTOR_ID) ||
      "patient_discovery~instagram-reel-analytics-by-url",
    minRemainingUsd: (() => {
      const parsed = Number.parseFloat(process.env.APIFY_MIN_REMAINING_USD || "0.15");
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0.15;
    })(),
    exhaustedCooldownMinutes: parsePositiveInt(
      process.env.APIFY_EXHAUSTED_COOLDOWN_MINUTES,
      30
    ),
    invalidCooldownMinutes: parsePositiveInt(
      process.env.APIFY_INVALID_COOLDOWN_MINUTES,
      60
    ),
    maxBatchSize: Math.min(
      25,
      parsePositiveInt(process.env.APIFY_BATCH_SIZE, 15)
    ),
  },

  viewsSync: {
    intervalMinutes: parseNonNegativeInt(
      process.env.SOCIAL_SYNC_INTERVAL_MINUTES,
      7
    ),
    staleAfterHours: parsePositiveInt(process.env.VIEWS_STALE_AFTER_HOURS, 24),
    attemptCooldownMinutes: parsePositiveInt(
      process.env.VIEWS_ATTEMPT_COOLDOWN_MINUTES,
      60
    ),
    batchSize: Math.min(
      50,
      parsePositiveInt(process.env.VIEWS_SYNC_BATCH_SIZE, 20)
    ),
    maxBatchesPerCycle: parsePositiveInt(
      process.env.VIEWS_SYNC_MAX_BATCHES_PER_CYCLE,
      3
    ),
    enableApifyFallback: process.env.ENABLE_APIFY_FALLBACK !== "false",
    cronSecret: cleanSecret(process.env.CRON_SECRET),
  },

  previewTokenSecret: cleanSecret(process.env.PREVIEW_TOKEN_SECRET),
  internalApiKey: cleanSecret(process.env.INTERNAL_API_KEY),

  imports: {
    maxUrls: parsePositiveInt(process.env.MAX_IMPORT_URLS, 20000),
    batchSize: parsePositiveInt(process.env.IMPORT_BATCH_SIZE, 100),
    workerConcurrency: Math.min(
      25,
      parsePositiveInt(process.env.WORKER_CONCURRENCY, 10)
    ),
    metaRequestDelayMs: parseNonNegativeInt(
      process.env.META_REQUEST_DELAY_MS,
      25
    ),
    maxRetries: parsePositiveInt(process.env.META_MAX_RETRIES, 3),
  },
};
