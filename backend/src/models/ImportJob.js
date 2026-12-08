import mongoose from "mongoose";

const importJobSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Client",
      required: true,
      index: true,
    },
    reportId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Report",
      required: true,
      index: true,
    },
    sourceType: {
      type: String,
      enum: ["one_link", "bulk_paste", "csv", "xlsx"],
      required: true,
    },
    fileName: {
      type: String,
      default: "",
    },
    defaults: {
      date: { type: String, default: "" },
      category: { type: String, default: "Reel" },
      status: { type: String, default: "Published" },
      member: { type: String, default: "Account Team" },
    },
    status: {
      type: String,
      enum: [
        "queued",
        "processing",
        "completed",
        "completed_with_errors",
        "failed",
        "cancelled",
      ],
      default: "queued",
      index: true,
    },
    total: { type: Number, default: 0 },
    processed: { type: Number, default: 0 },
    successful: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    duplicate: { type: Number, default: 0 },
    upfrontDuplicates: { type: Number, default: 0 },
    upfrontFailed: { type: Number, default: 0 },
    pending: { type: Number, default: 0 },
    cancelled: { type: Number, default: 0 },
    cancelRequested: {
      type: Boolean,
      default: false,
    },
    startedAt: {
      type: Date,
      default: null,
    },
    finishedAt: {
      type: Date,
      default: null,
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

importJobSchema.index({ clientId: 1, reportId: 1, createdAt: -1 });

export const ImportJob =
  mongoose.models.ImportJob || mongoose.model("ImportJob", importJobSchema);
