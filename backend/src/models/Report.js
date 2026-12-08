import mongoose from "mongoose";

const reportSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },
    createdByUid: {
      type: String,
      trim: true,
      default: "",
    },
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Client",
      required: [true, "clientId is required"],
      index: true,
    },
    title: {
      type: String,
      required: [true, "Report title is required"],
      trim: true,
      maxlength: 220,
    },
    projectName: {
      type: String,
      trim: true,
      default: "Campaign Delivery",
    },
    owner: {
      type: String,
      trim: true,
      default: "Account Team",
    },
    periodStart: {
      type: Date,
      required: true,
    },
    periodEnd: {
      type: Date,
      required: true,
    },
    summary: {
      type: String,
      trim: true,
      default: "",
    },
    status: {
      type: String,
      enum: ["Draft", "Published"],
      default: "Draft",
      index: true,
    },
    publishedAt: {
      type: Date,
      default: null,
    },
    publicToken: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    // Optional Super Admin overrides for report-level aggregate totals
    metricOverrides: {
      totalViews: { type: Number, default: null, min: 0 },
      totalLikes: { type: Number, default: null, min: 0 },
      totalComments: { type: Number, default: null, min: 0 },
      totalShares: { type: Number, default: null, min: 0 },
      updatedAt: { type: Date, default: null },
      updatedBy: { type: String, trim: true, default: null },
    },
    // Persistent atomic lock preventing overlapping automatic views-sync cycles
    viewsSyncLock: {
      lockedBy: { type: String, default: "" },
      lockedAt: { type: Date, default: null },
      expiresAt: { type: Date, default: null },
    },
  },
  {
    timestamps: true,
  }
);

reportSchema.index({ clientId: 1, updatedAt: -1 });
reportSchema.index({ clientId: 1, status: 1, updatedAt: -1 });
reportSchema.index({ organizationId: 1, clientId: 1, updatedAt: -1 });

export const Report =
  mongoose.models.Report || mongoose.model("Report", reportSchema);
