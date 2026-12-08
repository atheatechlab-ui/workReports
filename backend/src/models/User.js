import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    uid: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      default: "",
      index: true,
    },
    name: {
      type: String,
      trim: true,
      default: "",
    },
    photoUrl: {
      type: String,
      trim: true,
      default: "",
    },
    provider: {
      type: String,
      trim: true,
      default: "password",
    },
    role: {
      type: String,
      enum: ["user", "super_admin"],
      default: "user",
      index: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },
    organizationName: {
      type: String,
      trim: true,
      default: "",
    },
    organizationRole: {
      type: String,
      enum: ["owner", "member"],
      default: "owner",
    },
    inviteStatus: {
      type: String,
      enum: ["active", "pending"],
      default: "active",
      index: true,
    },
    emailVerified: {
      type: Boolean,
      default: false,
    },
    lastLoginAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
  }
);

export const User =
  mongoose.models.User || mongoose.model("User", userSchema);
