import mongoose from "mongoose";

const failedImportItemSchema = new mongoose.Schema(
  {
    jobId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ImportJob",
      required: true,
      index: true,
    },
    jobItemId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ImportJobItem",
      default: null,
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
      default: "",
    },
    errorCode: {
      type: String,
      required: true,
    },
    errorMessage: {
      type: String,
      required: true,
    },
    retryable: {
      type: Boolean,
      default: false,
      index: true,
    },
    attempts: {
      type: Number,
      default: 1,
    },
    resolved: {
      type: Boolean,
      default: false,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

failedImportItemSchema.index({ jobId: 1, resolved: 1, retryable: 1 });

export const FailedImportItem =
  mongoose.models.FailedImportItem ||
  mongoose.model("FailedImportItem", failedImportItemSchema);
