import mongoose from "mongoose";
import { User } from "../models/User.js";
import { env } from "../config/env.js";
import { verifyFirebaseIdToken } from "../config/firebaseAdmin.js";

function extractBearerToken(authHeader = "") {
  const raw = String(authHeader || "").trim();
  if (!raw.toLowerCase().startsWith("bearer ")) return "";
  return raw.slice(7).trim();
}

function buildDefaultOrganizationName(resolvedName = "", email = "") {
  const base =
    String(resolvedName || "").trim() ||
    (email ? String(email).split("@")[0] : "Personal");
  return `${base}'s Organization`;
}

function resolveServerAssignedRole(decodedToken, existingUser, superAdminConfig) {
  const claimRole = String(decodedToken?.role || "").trim().toLowerCase();
  if (
    claimRole === "super_admin" ||
    decodedToken?.superAdmin === true ||
    decodedToken?.admin === true
  ) {
    return "super_admin";
  }

  const uid = String(decodedToken?.uid || "").trim();
  if (uid && superAdminConfig.superAdminUids.includes(uid)) {
    return "super_admin";
  }

  const emailLower = String(decodedToken?.email || "").trim().toLowerCase();
  if (
    emailLower &&
    decodedToken?.email_verified === true &&
    superAdminConfig.superAdminEmails.includes(emailLower)
  ) {
    return "super_admin";
  }

  if (existingUser?.role === "super_admin") {
    return "super_admin";
  }

  return "user";
}

export function createAuthMiddleware(options = {}) {
  const verifyToken = options.verifyIdToken || verifyFirebaseIdToken;
  const UserModel = options.UserModel || User;
  const superAdminConfig = {
    superAdminEmails:
      options.superAdminEmails || env.firebase.superAdminEmails || [],
    superAdminUids:
      options.superAdminUids || env.firebase.superAdminUids || [],
  };

  async function requireAuth(req, res, next) {
    if (req.headers["x-preview-token"] || req.query?.token) {
      return res.status(403).json({
        success: false,
        code: "FORBIDDEN_PREVIEW_ACCESS",
        message: "Forbidden: client preview links cannot access internal APIs.",
      });
    }

    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      return res.status(401).json({
        success: false,
        code: "AUTH_TOKEN_MISSING",
        message: "Unauthorized: Authentication token required.",
      });
    }

    let decoded;
    try {
      decoded = await verifyToken(token);
    } catch (err) {
      if (err?.code === "FIREBASE_NOT_CONFIGURED") {
        return res.status(503).json({
          success: false,
          code: "FIREBASE_NOT_CONFIGURED",
          message: "Authentication service is not configured on the server.",
        });
      }
      const isExpired =
        err?.code === "auth/id-token-expired" ||
        err?.code === "auth/id-token-revoked";
      return res.status(401).json({
        success: false,
        code: isExpired ? "AUTH_TOKEN_EXPIRED" : "AUTH_INVALID_TOKEN",
        message: isExpired
          ? "Session expired. Please sign in again."
          : "Unauthorized: Invalid or expired authentication token.",
      });
    }

    const uid = String(decoded?.uid || "").trim();
    if (!uid) {
      return res.status(401).json({
        success: false,
        code: "AUTH_INVALID_TOKEN",
        message: "Unauthorized: Verified token does not include a valid UID.",
      });
    }

    const email = String(decoded.email || "").trim().toLowerCase();
    const emailVerified = Boolean(decoded.email_verified);
    const provider =
      String(decoded.firebase?.sign_in_provider || "").trim() || "password";
    const tokenName = String(decoded.name || "").trim();
    const photoUrl = String(decoded.picture || "").trim();

    let userDoc = await UserModel.findOne({ uid }).lean();
    const now = new Date();
    const resolvedName =
      tokenName || userDoc?.name || (email ? email.split("@")[0] : "User");

    if (!userDoc && email && emailVerified) {
      const pendingInvite = await UserModel.findOne({
        email,
        inviteStatus: "pending",
      }).lean();
      if (pendingInvite?.organizationId) {
        const invitedRole = resolveServerAssignedRole(
          decoded,
          pendingInvite,
          superAdminConfig
        );
        const claimedDoc = await UserModel.findOneAndUpdate(
          { _id: pendingInvite._id, inviteStatus: "pending" },
          {
            $set: {
              uid,
              email,
              name: resolvedName || pendingInvite.name,
              photoUrl,
              provider,
              role: invitedRole,
              organizationRole:
                pendingInvite.organizationRole === "owner" ? "owner" : "member",
              inviteStatus: "active",
              emailVerified: true,
              lastLoginAt: now,
            },
          },
          { returnDocument: "after", new: true }
        );
        if (claimedDoc) {
          userDoc = claimedDoc.toObject ? claimedDoc.toObject() : claimedDoc;
        }
      }
    }

    if (!userDoc) {
      const role = resolveServerAssignedRole(decoded, null, superAdminConfig);
      const newOrgId = new mongoose.Types.ObjectId();
      userDoc = await UserModel.create({
        uid,
        email,
        name: resolvedName,
        photoUrl,
        provider,
        role,
        organizationId: newOrgId,
        organizationName: buildDefaultOrganizationName(resolvedName, email),
        organizationRole: "owner",
        inviteStatus: "active",
        emailVerified,
        lastLoginAt: now,
      });
      userDoc = userDoc.toObject ? userDoc.toObject() : userDoc;
    } else {
      const role = resolveServerAssignedRole(decoded, userDoc, superAdminConfig);
      const ensuredOrgId =
        userDoc.organizationId || new mongoose.Types.ObjectId();
      const ensuredOrgName =
        String(userDoc.organizationName || "").trim() ||
        buildDefaultOrganizationName(resolvedName, email);
      const ensuredOrgRole =
        userDoc.organizationRole === "member" ? "member" : "owner";
      const updatedDoc = await UserModel.findOneAndUpdate(
        { uid },
        {
          $set: {
            email: email || userDoc.email || "",
            ...(tokenName ? { name: tokenName } : {}),
            ...(photoUrl ? { photoUrl } : {}),
            provider,
            role,
            organizationId: ensuredOrgId,
            organizationName: ensuredOrgName,
            organizationRole: ensuredOrgRole,
            inviteStatus: "active",
            emailVerified,
            lastLoginAt: now,
          },
        },
        { returnDocument: "after", new: true }
      );
      if (updatedDoc) {
        userDoc = updatedDoc.toObject ? updatedDoc.toObject() : updatedDoc;
      } else {
        userDoc = {
          ...userDoc,
          organizationId: ensuredOrgId,
          organizationName: ensuredOrgName,
          organizationRole: ensuredOrgRole,
        };
      }
    }

    const organizationId = String(userDoc.organizationId);
    req.organizationId = organizationId;
    req.user = {
      id: String(userDoc._id),
      uid: userDoc.uid,
      email: userDoc.email,
      name: userDoc.name,
      photoUrl: userDoc.photoUrl || "",
      provider: userDoc.provider || provider,
      role: userDoc.role === "super_admin" ? "super_admin" : "user",
      organizationId,
      organizationName: userDoc.organizationName || "Organization Workspace",
      organizationRole:
        userDoc.organizationRole === "member" ? "member" : "owner",
      emailVerified: Boolean(userDoc.emailVerified),
    };

    return next();
  }

  function requireSuperAdmin(req, res, next) {
    if (req.headers["x-preview-token"] || req.query?.token) {
      return res.status(403).json({
        success: false,
        message:
          "Forbidden: client preview access is not permitted to perform admin actions.",
      });
    }

    if (!req.user) {
      return res.status(401).json({
        success: false,
        code: "AUTH_TOKEN_MISSING",
        message: "Unauthorized: Authentication required.",
      });
    }

    if (String(req.user.role || "").trim().toLowerCase() !== "super_admin") {
      return res.status(403).json({
        success: false,
        code: "FORBIDDEN_SUPER_ADMIN",
        message: "Forbidden: Super Admin access is required.",
      });
    }

    req.adminActor =
      String(req.user.email || req.user.name || req.user.uid).trim() ||
      "super_admin";

    return next();
  }

  return {
    requireAuth,
    requireSuperAdmin,
  };
}

export const defaultAuthMiddleware = createAuthMiddleware();
export const requireAuth = defaultAuthMiddleware.requireAuth;
export const requireSuperAdmin = defaultAuthMiddleware.requireSuperAdmin;

export function getRequiredOrganizationId(req) {
  const orgId = String(
    req?.organizationId || req?.user?.organizationId || ""
  ).trim();
  if (!orgId || !mongoose.Types.ObjectId.isValid(orgId)) {
    const err = new Error("Forbidden: valid organization membership required.");
    err.statusCode = 403;
    throw err;
  }
  return orgId;
}
