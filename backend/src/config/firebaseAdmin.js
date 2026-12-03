import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { cert, getApp, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { env } from "./env.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseServiceAccount() {
  if (env.firebase.serviceAccountJson) {
    let raw = env.firebase.serviceAccountJson;
    if (!raw.startsWith("{")) {
      raw = Buffer.from(raw, "base64").toString("utf8");
    }
    const parsed = JSON.parse(raw);
    if (parsed.private_key && typeof parsed.private_key === "string") {
      parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
    }
    return parsed;
  }

  if (
    env.firebase.projectId &&
    env.firebase.clientEmail &&
    env.firebase.privateKey
  ) {
    return {
      projectId: env.firebase.projectId,
      clientEmail: env.firebase.clientEmail,
      privateKey: env.firebase.privateKey,
    };
  }

  return null;
}

/**
 * Resolves the Firebase Project ID from backend env first, or falls back to the
 * non-secret VITE_FIREBASE_PROJECT_ID in local development so token signature
 * verification against Google's public X509 certificates works out of the box.
 */
export function resolveFirebaseProjectId() {
  if (env.firebase.projectId) return env.firebase.projectId;
  const serviceAccount = parseServiceAccount();
  if (serviceAccount?.project_id || serviceAccount?.projectId) {
    return serviceAccount.project_id || serviceAccount.projectId;
  }
  if (process.env.VITE_FIREBASE_PROJECT_ID) {
    return String(process.env.VITE_FIREBASE_PROJECT_ID).trim();
  }
  try {
    const siblingFrontendEnv = path.resolve(__dirname, "../../../frontend/.env");
    if (fs.existsSync(siblingFrontendEnv)) {
      const content = fs.readFileSync(siblingFrontendEnv, "utf8");
      const match = content.match(/^VITE_FIREBASE_PROJECT_ID=(.+)$/m);
      if (match?.[1]) {
        return match[1].trim().replace(/^["']|["']$/g, "");
      }
    }
  } catch {
    // Ignore optional sibling env read errors
  }
  return "";
}

export function hasFullServiceAccountCredentials() {
  return Boolean(
    parseServiceAccount() || process.env.GOOGLE_APPLICATION_CREDENTIALS
  );
}

export function isFirebaseAdminConfigured() {
  return Boolean(
    getApps().length > 0 ||
      hasFullServiceAccountCredentials() ||
      resolveFirebaseProjectId()
  );
}

export function getFirebaseAdminApp() {
  if (getApps().length > 0) {
    return getApp();
  }

  const serviceAccount = parseServiceAccount();
  if (serviceAccount) {
    return initializeApp({
      credential: cert(serviceAccount),
      projectId:
        serviceAccount.project_id ||
        serviceAccount.projectId ||
        resolveFirebaseProjectId() ||
        undefined,
    });
  }

  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    const pid = resolveFirebaseProjectId();
    return initializeApp(pid ? { projectId: pid } : {});
  }

  const fallbackProjectId = resolveFirebaseProjectId();
  if (fallbackProjectId) {
    return initializeApp({ projectId: fallbackProjectId });
  }

  return null;
}

export function getFirebaseAdminAuth() {
  const app = getFirebaseAdminApp();
  if (!app) {
    const err = new Error(
      "Firebase Admin credentials are not configured on the server."
    );
    err.code = "FIREBASE_NOT_CONFIGURED";
    throw err;
  }
  return getAuth(app);
}

/**
 * Cryptographically verifies a Firebase ID token's signature, expiry, audience,
 * and issuer. Also verifies token revocation when service-account credentials
 * are available.
 */
export async function verifyFirebaseIdToken(idToken) {
  const auth = getFirebaseAdminAuth();
  const checkRevoked = hasFullServiceAccountCredentials();
  return auth.verifyIdToken(idToken, checkRevoked);
}
