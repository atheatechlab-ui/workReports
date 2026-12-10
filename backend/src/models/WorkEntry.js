import mongoose from "mongoose";

const metricFieldStatusSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["verified", "unavailable", "not_applicable", "failed"],
      default: "unavailable",
    },
    reason: {
      type: String,
      default: "",
    },
    platform: {
      type: String,
      default: "",
    },
    contentType: {
      type: String,
      default: "",
    },
    contentId: {
      type: String,
      default: "",
    },
    source: {
      type: String,
      default: "",
    },
    errorCode: {
      type: String,
      default: "",
    },
    attemptedAt: {
      type: Date,
      default: null,
    },
  },
  { _id: false }
);

const workEntrySchema = new mongoose.Schema(
  {
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Client",
      required: [true, "clientId is required"],
      index: true,
    },
    reportId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Report",
      required: [true, "reportId is required"],
      index: true,
    },
    importJobId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ImportJob",
      default: null,
      index: true,
    },
    postUrl: {
      type: String,
      required: [true, "postUrl is required"],
      trim: true,
    },
    normalizedUrl: {
      type: String,
      required: [true, "normalizedUrl is required"],
      trim: true,
    },
    canonicalUrl: {
      type: String,
      trim: true,
      default: "",
    },
    platform: {
      type: String,
      enum: ["Instagram", "Facebook", "Other"],
      default: "Instagram",
      index: true,
    },
    deliverable: {
      type: String,
      trim: true,
      default: "",
    },
    caption: {
      type: String,
      trim: true,
      default: "",
    },
    thumbnail: {
      type: String,
      trim: true,
      default: "",
    },
    date: {
      type: String, // Stored as YYYY-MM-DD for exact date-group queries
      required: true,
      index: true,
    },
    category: {
      type: String,
      enum: ["Reel", "Static Post"],
      default: "Reel",
      index: true,
    },
    member: {
      type: String,
      trim: true,
      default: "Unassigned",
    },
    pagePostId: {
      type: String,
      trim: true,
      default: "",
    },
    page: {
      type: String,
      trim: true,
      default: "",
    },
    pageUrl: {
      type: String,
      trim: true,
      default: "",
    },
    // Unavailable metrics MUST remain null — never fabricated as 0
    views: {
      type: Number,
      default: null,
    },
    likes: {
      type: Number,
      default: null,
    },
    shares: {
      type: Number,
      default: null,
    },
    comments: {
      type: Number,
      default: null,
    },
    // Optional Super Admin metric overrides — original imported fields remain untouched
    metricOverrides: {
      views: {
        type: Number,
        default: null,
        min: 0,
      },
      likes: {
        type: Number,
        default: null,
        min: 0,
      },
      shares: {
        type: Number,
        default: null,
        min: 0,
      },
      comments: {
        type: Number,
        default: null,
        min: 0,
      },
      updatedAt: {
        type: Date,
        default: null,
      },
      updatedBy: {
        type: String,
        trim: true,
        default: null,
      },
    },
    status: {
      type: String,
      enum: ["Published", "Approved", "In Review", "Scheduled", "Completed"],
      default: "Published",
      index: true,
    },
    metricStatus: {
      type: String,
      enum: ["verified", "partial", "unavailable", "failed"],
      default: "unavailable",
    },
    metricDetails: {
      views: { type: metricFieldStatusSchema, default: () => ({}) },
      likes: { type: metricFieldStatusSchema, default: () => ({}) },
      shares: { type: metricFieldStatusSchema, default: () => ({}) },
      comments: { type: metricFieldStatusSchema, default: () => ({}) },
    },
    dataSource: {
      type: String,
      default: "Unavailable",
    },
    fetchedAt: {
      type: Date,
      default: null,
    },
    lastUpdatedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Prevent duplicate URLs within the same report
workEntrySchema.index({ reportId: 1, normalizedUrl: 1 }, { unique: true });
workEntrySchema.index({ reportId: 1, canonicalUrl: 1 });
// Efficient client/report isolated filtering & newest-date-first grouping
workEntrySchema.index({ clientId: 1, reportId: 1, date: -1, createdAt: -1 });
workEntrySchema.index({ reportId: 1, category: 1, date: -1, createdAt: -1 });
workEntrySchema.index({ reportId: 1, category: 1, views: 1, fetchedAt: 1 });
workEntrySchema.index({ reportId: 1, status: 1, date: -1 });

export const WorkEntry =
  mongoose.models.WorkEntry || mongoose.model("WorkEntry", workEntrySchema);
