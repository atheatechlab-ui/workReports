import mongoose from "mongoose";

const clientSchema = new mongoose.Schema(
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
    name: {
      type: String,
      required: [true, "Client name is required"],
      trim: true,
      maxlength: 160,
    },
    industry: {
      type: String,
      trim: true,
      default: "Digital Marketing",
    },
    contactName: {
      type: String,
      trim: true,
      default: "",
    },
    contactEmail: {
      type: String,
      trim: true,
      lowercase: true,
      default: "",
    },
    accountManager: {
      type: String,
      trim: true,
      default: "Unassigned",
    },
    defaultProject: {
      type: String,
      trim: true,
      default: "Monthly Content Retainer",
    },
    status: {
      type: String,
      enum: ["Active", "Onboarding", "Paused"],
      default: "Active",
      index: true,
    },
    billingType: {
      type: String,
      enum: ["Monthly Retainer", "Time & Materials", "Fixed Milestone"],
      default: "Monthly Retainer",
    },
    accentColor: {
      type: String,
      default: "indigo",
    },
  },
  {
    timestamps: true,
  }
);

clientSchema.index({ name: 1 });
clientSchema.index({ organizationId: 1, createdAt: -1 });

export const Client =
  mongoose.models.Client || mongoose.model("Client", clientSchema);
