import mongoose from "mongoose";

const reportSchema = new mongoose.Schema(
  {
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
  },
  {
    timestamps: true,
  }
);

reportSchema.index({ clientId: 1, updatedAt: -1 });
reportSchema.index({ clientId: 1, status: 1, updatedAt: -1 });

export const Report =
  mongoose.models.Report || mongoose.model("Report", reportSchema);
