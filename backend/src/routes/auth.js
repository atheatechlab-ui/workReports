import mongoose from "mongoose";
import { Router } from "express";
import { User } from "../models/User.js";

function sanitizeMember(doc) {
  return {
    id: String(doc._id),
    email: doc.email || "",
    name: doc.name || "",
    role: doc.role === "super_admin" ? "super_admin" : "user",
    organizationRole: doc.organizationRole === "member" ? "member" : "owner",
    inviteStatus: doc.inviteStatus === "pending" ? "pending" : "active",
    emailVerified: Boolean(doc.emailVerified),
  };
}

export function createAuthRouter(options = {}) {
  const router = Router();
  const UserModel = options.UserModel || User;

  router.get("/me", (req, res) => {
    res.json({
      success: true,
      user: req.user,
    });
  });

  // Allows an authenticated user to sync their display name cleanly after signup
  // without ever trusting client-supplied role, uid, organizationId, or email fields.
  router.post("/sync-profile", async (req, res, next) => {
    try {
      const uid = req.user?.uid;
      if (!uid) {
        return res.status(401).json({
          success: false,
          message: "Unauthorized",
        });
      }

      const rawName = String(req.body?.name || "").trim().slice(0, 120);
      if (!rawName) {
        return res.json({ success: true, user: req.user });
      }

      const updatedDoc = await UserModel.findOneAndUpdate(
        { uid },
        { $set: { name: rawName } },
        { returnDocument: "after", new: true }
      );
      const updated = updatedDoc?.toObject ? updatedDoc.toObject() : updatedDoc;

      const nextUser = updated
        ? {
            id: String(updated._id),
            uid: updated.uid,
            email: updated.email,
            name: updated.name,
            photoUrl: updated.photoUrl || "",
            provider: updated.provider || req.user.provider,
            role: updated.role === "super_admin" ? "super_admin" : "user",
            organizationId: String(
              updated.organizationId || req.user.organizationId || ""
            ),
            organizationName:
              updated.organizationName || req.user.organizationName || "",
            organizationRole:
              updated.organizationRole === "member" ? "member" : "owner",
            emailVerified: Boolean(updated.emailVerified),
          }
        : { ...req.user, name: rawName };

      return res.json({ success: true, user: nextUser });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/organization/members", async (req, res, next) => {
    try {
      const orgId = req.organizationId || req.user?.organizationId;
      if (!orgId || !mongoose.Types.ObjectId.isValid(orgId)) {
        return res.status(403).json({
          success: false,
          message: "Forbidden: valid organization membership required.",
        });
      }
      const members = await UserModel.find({
        organizationId: new mongoose.Types.ObjectId(orgId),
      })
        .sort({ createdAt: 1 })
        .lean();

      return res.json({
        success: true,
        organizationId: orgId,
        organizationName: req.user?.organizationName || "",
        members: members.map(sanitizeMember),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post("/organization/members", async (req, res, next) => {
    try {
      const orgId = req.organizationId || req.user?.organizationId;
      if (!orgId || !mongoose.Types.ObjectId.isValid(orgId)) {
        return res.status(403).json({
          success: false,
          message: "Forbidden: valid organization membership required.",
        });
      }
      if (
        req.user?.organizationRole !== "owner" &&
        req.user?.role !== "super_admin"
      ) {
        return res.status(403).json({
          success: false,
          message: "Forbidden: only organization owners can invite members.",
        });
      }

      const email = String(req.body?.email || "").trim().toLowerCase();
      const name = String(req.body?.name || "").trim().slice(0, 120);
      if (!email || !email.includes("@")) {
        return res.status(400).json({
          success: false,
          message: "A valid member email address is required.",
        });
      }

      const orgObjId = new mongoose.Types.ObjectId(orgId);
      const existing = await UserModel.findOne({ email }).lean();
      if (existing) {
        if (
          existing.organizationId &&
          String(existing.organizationId) !== String(orgObjId)
        ) {
          return res.status(409).json({
            success: false,
            message:
              "User already belongs to a different organization workspace.",
          });
        }

        const updated = await UserModel.findOneAndUpdate(
          { _id: existing._id },
          {
            $set: {
              organizationId: orgObjId,
              organizationName: req.user?.organizationName || "",
              organizationRole:
                existing.organizationRole === "owner" ? "owner" : "member",
              ...(name ? { name } : {}),
            },
          },
          { returnDocument: "after", new: true }
        );
        const doc = updated?.toObject ? updated.toObject() : updated || existing;
        return res.json({ success: true, member: sanitizeMember(doc) });
      }

      const created = await UserModel.create({
        uid: `pending_invite:${email}`,
        email,
        name: name || email.split("@")[0],
        role: "user",
        organizationId: orgObjId,
        organizationName: req.user?.organizationName || "",
        organizationRole: "member",
        inviteStatus: "pending",
        emailVerified: false,
      });
      const createdObj = created.toObject ? created.toObject() : created;
      return res.status(201).json({ success: true, member: sanitizeMember(createdObj) });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
