import { Router } from "express";
import { User } from "../models/User.js";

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
  // without ever trusting client-supplied role, uid, or email fields.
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
            emailVerified: Boolean(updated.emailVerified),
          }
        : { ...req.user, name: rawName };

      return res.json({ success: true, user: nextUser });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
