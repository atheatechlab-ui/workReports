import mongoose from "mongoose";

const importJobItemSchema = new mongoose.Schema(
  {
    jobId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ImportJob",
      required: true,
      index: true,
    },
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Client",
      required: true,
    },
    reportId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Report",
      required: true,
    },
    rowIndex: {
      type: Number,
      default: 0,
    },
    originalUrl: {
      type: String,
      required: true,
    },
    normalizedUrl: {
      type: String,
      required: true,
    },
    platform: {
      type: String,
      default: "Instagram",
    },
    inferredCategory: {
      type: String,
      enum: ["Reel", "Static Post"],
      default: "Reel",
    },
    overrides: {
      date: { type: String, default: "" },
      category: { type: String, default: "" },
      status: { type: String, default: "" },
      member: { type: String, default: "" },
      deliverable: { type: String, default: "" },
      page: { type: String, default: "" },
    },
    state: {
      type: String,
      enum: ["pending", "succeeded", "failed", "duplicate", "cancelled"],
      default: "pending",
      index: true,
    },
    attempts: {
      type: Number,
      default: 0,
    },
    retryable: {
      type: Boolean,
      default: false,
    },
    errorCode: {
      type: String,
      default: "",
    },
    errorMessage: {
      type: String,
      default: "",
    },
  },
  {
    timestamps: true,
  }
);

importJobItemSchema.index({ jobId: 1, state: 1, rowIndex: 1 });

export const ImportJobItem =
  mongoose.models.ImportJobItem ||
  mongoose.model("ImportJobItem", importJobItemSchema);
