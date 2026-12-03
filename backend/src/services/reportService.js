import crypto from "crypto";
import mongoose from "mongoose";
import { Client } from "../models/Client.js";
import { Report } from "../models/Report.js";
import { ClientPreviewToken } from "../models/ClientPreviewToken.js";
import { WorkEntry } from "../models/WorkEntry.js";
import { serializeWorkEntriesToCsv } from "../utils/csvExport.js";
import { MetaApiService } from "./metaApiService.js";
import { normalizeSocialUrl } from "../utils/urlNormalizer.js";

function httpError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

const METRIC_FIELDS = ["views", "likes", "shares", "comments"];
const REPORT_TOTAL_FIELDS = [
  "totalViews",
  "totalLikes",
  "totalComments",
  "totalShares",
];

function resolveReportStatsWithOverrides(calculatedStats, overrides = {}) {
  const calc = {
    totalEntries: calculatedStats?.totalEntries || 0,
    reelsCount: calculatedStats?.reelsCount || 0,
    staticCount: calculatedStats?.staticCount || 0,
    totalViews: coerceNullableMetric(calculatedStats?.totalViews),
    totalLikes: coerceNullableMetric(calculatedStats?.totalLikes),
    totalShares: coerceNullableMetric(calculatedStats?.totalShares),
    totalComments: coerceNullableMetric(calculatedStats?.totalComments),
  };
  const metricOverrides = {
    totalViews: coerceNullableMetric(overrides?.totalViews),
    totalLikes: coerceNullableMetric(overrides?.totalLikes),
    totalComments: coerceNullableMetric(overrides?.totalComments),
    totalShares: coerceNullableMetric(overrides?.totalShares),
    updatedAt: overrides?.updatedAt || null,
    updatedBy: overrides?.updatedBy || null,
  };
  const stats = {
    ...calc,
    totalViews:
      metricOverrides.totalViews !== null
        ? metricOverrides.totalViews
        : calc.totalViews,
    totalLikes:
      metricOverrides.totalLikes !== null
        ? metricOverrides.totalLikes
        : calc.totalLikes,
    totalComments:
      metricOverrides.totalComments !== null
        ? metricOverrides.totalComments
        : calc.totalComments,
    totalShares:
      metricOverrides.totalShares !== null
        ? metricOverrides.totalShares
        : calc.totalShares,
  };

  return { stats, calculatedStats: calc, metricOverrides };
}

function coerceNullableMetric(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
  }
  return null;
}

function parseMetricOverrideValue(raw, fieldName) {
  if (raw === null || raw === "") return null;
  if (typeof raw === "boolean" || typeof raw === "object") {
    throw httpError(
      `Invalid ${fieldName}: must be a non-negative integer or null.`,
      400
    );
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
      throw httpError(
        `Invalid ${fieldName}: must be a non-negative integer or null.`,
        400
      );
    }
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!/^\d+$/.test(trimmed)) {
      throw httpError(
        `Invalid ${fieldName}: must be a non-negative integer or null.`,
        400
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      throw httpError(
        `Invalid ${fieldName}: value exceeds safe integer range.`,
        400
      );
    }
    return parsed;
  }
  throw httpError(
    `Invalid ${fieldName}: must be a non-negative integer or null.`,
    400
  );
}

function effectiveMetricExpr(field) {
  return {
    $ifNull: [`$metricOverrides.${field}`, { $ifNull: [`$${field}`, null] }],
  };
}

export function resolveEffectiveEntryMetrics(entry = {}) {
  const overrides = entry.metricOverrides || {};
  const originalMetrics = {};
  const effectiveMetrics = {};
  const metricOverrides = {};

  for (const field of METRIC_FIELDS) {
    const orig = coerceNullableMetric(entry[field]);
    const over = coerceNullableMetric(overrides[field]);
    originalMetrics[field] = orig;
    metricOverrides[field] = over;
    effectiveMetrics[field] = over !== null ? over : orig;
  }

  return {
    effectiveMetrics,
    originalMetrics,
    metricOverrides: {
      ...metricOverrides,
      updatedAt: overrides.updatedAt || null,
      updatedBy: overrides.updatedBy || null,
    },
  };
}

function buildEffectiveMetricMeta(entry, effectiveMetrics, metricOverrides) {
  const baseDetails =
    entry.metricDetails && typeof entry.metricDetails === "object"
      ? { ...entry.metricDetails }
      : {};
  let hasOverride = false;

  for (const field of METRIC_FIELDS) {
    if (metricOverrides[field] !== null) {
      hasOverride = true;
      baseDetails[field] = {
        ...(baseDetails[field] || {}),
        value: metricOverrides[field],
        status: "manual_override",
        source: "super_admin_override",
      };
    }
  }

  if (!hasOverride) {
    return {
      metricStatus: entry.metricStatus || "unavailable",
      metricDetails: baseDetails,
    };
  }

  const anyAvailable = METRIC_FIELDS.some(
    (field) => effectiveMetrics[field] !== null
  );
  if (!anyAvailable) {
    return {
      metricStatus: entry.metricStatus || "unavailable",
      metricDetails: baseDetails,
    };
  }

  const applicableComplete =
    (entry.category !== "Reel" || effectiveMetrics.views !== null) &&
    effectiveMetrics.likes !== null &&
    effectiveMetrics.comments !== null;

  return {
    metricStatus: applicableComplete ? "verified" : "partial",
    metricDetails: baseDetails,
  };
}

function formatAdminWorkEntry(entry) {
  const { effectiveMetrics, originalMetrics, metricOverrides } =
    resolveEffectiveEntryMetrics(entry);
  const { metricStatus, metricDetails } = buildEffectiveMetricMeta(
    entry,
    effectiveMetrics,
    metricOverrides
  );
  const hasMetricOverrides = METRIC_FIELDS.some(
    (field) => metricOverrides[field] !== null
  );

  return {
    ...entry,
    id: String(entry._id),
    views: effectiveMetrics.views,
    likes: effectiveMetrics.likes,
    shares: effectiveMetrics.shares,
    comments: effectiveMetrics.comments,
    originalMetrics,
    metricOverrides,
    metricStatus,
    metricDetails,
    hasMetricOverrides,
  };
}

function sanitizePublicThumbnail(rawUrl = "") {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      Boolean(parsed.hostname)
    ) {
      return parsed.toString();
    }
  } catch {
    // Discard malformed stored values like "https:" so preview can fall back via postUrl
  }
  return "";
}

export function generatePreviewToken(clientName = "report") {
  const slug =
    String(clientName)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .slice(0, 8) || "client";
  const rand = crypto.randomBytes(8).toString("hex");
  return `wr_tok_${slug}_${rand}`;
}

function assertValidObjectId(id, label = "ID") {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw httpError(`Invalid ${label}: "${id}"`, 400);
  }
}

function buildWorkEntryFilter(
  baseScope,
  { category, postType, status, dateFrom, dateTo, search } = {}
) {
  const filter = { ...baseScope };

  const resolvedCategory = category || postType;
  if (resolvedCategory && resolvedCategory !== "All") {
    filter.category = resolvedCategory;
  }
  if (status && status !== "All") {
    filter.status = status;
  }
  if (dateFrom || dateTo) {
    filter.date = {};
    if (dateFrom) filter.date.$gte = String(dateFrom).slice(0, 10);
    if (dateTo) filter.date.$lte = String(dateTo).slice(0, 10);
  }
  if (search && search.trim()) {
    const regex = new RegExp(
      search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i"
    );
    filter.$or = [
      { deliverable: regex },
      { member: regex },
      { page: regex },
      { pagePostId: regex },
      { normalizedUrl: regex },
    ];
  }

  return filter;
}

async function aggregateEntryStats(EntryModel, matchFilter) {
  const [st] = await EntryModel.aggregate([
    { $match: matchFilter },
    {
      $group: {
        _id: "$reportId",
        totalEntries: { $sum: 1 },
        reelsCount: {
          $sum: { $cond: [{ $eq: ["$category", "Reel"] }, 1, 0] },
        },
        staticCount: {
          $sum: { $cond: [{ $eq: ["$category", "Static Post"] }, 1, 0] },
        },
        totalViews: { $sum: { $ifNull: [effectiveMetricExpr("views"), 0] } },
        viewsAvailableCount: {
          $sum: {
            $cond: [{ $ne: [effectiveMetricExpr("views"), null] }, 1, 0],
          },
        },
        totalLikes: { $sum: { $ifNull: [effectiveMetricExpr("likes"), 0] } },
        likesAvailableCount: {
          $sum: {
            $cond: [{ $ne: [effectiveMetricExpr("likes"), null] }, 1, 0],
          },
        },
        totalShares: { $sum: { $ifNull: [effectiveMetricExpr("shares"), 0] } },
        sharesAvailableCount: {
          $sum: {
            $cond: [{ $ne: [effectiveMetricExpr("shares"), null] }, 1, 0],
          },
        },
        totalComments: {
          $sum: { $ifNull: [effectiveMetricExpr("comments"), 0] },
        },
        commentsAvailableCount: {
          $sum: {
            $cond: [{ $ne: [effectiveMetricExpr("comments"), null] }, 1, 0],
          },
        },
      },
    },
  ]);

  return {
    totalEntries: st?.totalEntries || 0,
    reelsCount: st?.reelsCount || 0,
    staticCount: st?.staticCount || 0,
    totalViews: st?.viewsAvailableCount > 0 ? st.totalViews : null,
    totalLikes: st?.likesAvailableCount > 0 ? st.totalLikes : null,
    totalShares: st?.sharesAvailableCount > 0 ? st.totalShares : null,
    totalComments: st?.commentsAvailableCount > 0 ? st.totalComments : null,
  };
}

export function createReportService(models = {}) {
  const ClientModel = models.Client || Client;
  const ReportModel = models.Report || Report;
  const TokenModel = models.ClientPreviewToken || ClientPreviewToken;
  const EntryModel = models.WorkEntry || WorkEntry;
  const metaFetcher = models.metaApiService || new MetaApiService();

  function resolveViewsOrPreserve(fetchedVal, existingVal, clearPolluted = false) {
    if (typeof fetchedVal === "number" && Number.isFinite(fetchedVal)) {
      return Math.trunc(fetchedVal);
    }
    if (clearPolluted) return null;
    return typeof existingVal === "number" && Number.isFinite(existingVal)
      ? Math.trunc(existingVal)
      : null;
  }

  async function refreshSingleEntry(existing) {
    const normalizedUrl =
      existing.normalizedUrl ||
      normalizeSocialUrl(existing.postUrl).normalizedUrl ||
      existing.postUrl;

    let fetched;
    try {
      fetched = await metaFetcher.fetchPostMetrics({
        normalizedUrl,
        platform: existing.platform,
        inferredCategory: existing.category,
        pageName: existing.page,
        pagePostId: existing.pagePostId,
        skipOptionalMetadata: true,
      });
    } catch (err) {
      return {
        refreshed: false,
        updated: false,
        errorCode: err.code || "REFRESH_FAILED",
        message: err.message || "Could not refresh live views.",
        entry: formatAdminWorkEntry(existing),
      };
    }

    const now = fetched.fetchedAt ? new Date(fetched.fetchedAt) : new Date();
    const isReel = existing.category === "Reel";
    const prevCaptionLower = String(existing.caption || "").trim().toLowerCase();
    const clearLeaked2019 =
      isReel && existing.views === 2019 && fetched.views === null;
    const clearWatchPollution = isReel && prevCaptionLower === "popular videos";

    const nextViews = resolveViewsOrPreserve(
      fetched.views,
      existing.views,
      clearLeaked2019 || clearWatchPollution
    );

    const existingLikes = coerceNullableMetric(existing.likes);
    const existingComments = coerceNullableMetric(existing.comments);
    const existingShares = coerceNullableMetric(existing.shares);

    const rawViewsDetail = fetched.metricDetails?.views || {};
    let nextViewsDetail;
    if (isReel && fetched.views === null && typeof nextViews === "number") {
      nextViewsDetail = {
        status: "unavailable",
        reason:
          rawViewsDetail.reason ||
          "Retained existing Views; Instagram Reels Grid unavailable for verification.",
      };
    } else if (typeof nextViews === "number") {
      nextViewsDetail = {
        status: "verified",
        reason: rawViewsDetail.reason || "",
      };
    } else if (!isReel) {
      nextViewsDetail = {
        status: "not_applicable",
        reason:
          rawViewsDetail.reason ||
          "Views are not provided by the platform for static posts.",
      };
    } else {
      nextViewsDetail = {
        status: rawViewsDetail.status || "unavailable",
        reason: rawViewsDetail.reason || "Video view count unavailable.",
      };
    }

    const existingDetails =
      existing.metricDetails && typeof existing.metricDetails === "object"
        ? { ...existing.metricDetails }
        : {};
    const nextMetricDetails = {
      ...existingDetails,
      views: nextViewsDetail,
    };

    const nextMetricStatus =
      existingLikes !== null &&
      existingComments !== null &&
      (!isReel || nextViews !== null)
        ? "verified"
        : [nextViews, existingLikes, existingComments, existingShares].some(
              (v) => typeof v === "number"
            )
          ? "partial"
          : "unavailable";

    // Strictly update views & fetch provenance only — never overwrite Likes, Comments, Shares, caption, or overrides.
    const updatedDoc = await EntryModel.findOneAndUpdate(
      { _id: existing._id, clientId: existing.clientId, reportId: existing.reportId },
      {
        $set: {
          views: nextViews,
          dataSource: fetched.dataSource || existing.dataSource || "",
          metricStatus: nextMetricStatus,
          metricDetails: nextMetricDetails,
          fetchedAt: now,
          lastUpdatedAt: now,
        },
      },
      { returnDocument: "after", new: true }
    );

    await ReportModel.updateOne(
      { _id: existing.reportId, clientId: existing.clientId },
      { $set: { updatedAt: now } }
    );

    const plainUpdated = updatedDoc?.toObject
      ? updatedDoc.toObject()
      : updatedDoc || existing;

    return {
      refreshed: true,
      updated: true,
      entry: formatAdminWorkEntry(plainUpdated),
    };
  }

  return {
    async listClients() {
      const [clients, reportAgg, entryAgg] = await Promise.all([
        ClientModel.find({}).sort({ createdAt: -1 }).lean(),
        ReportModel.aggregate([
          {
            $group: {
              _id: "$clientId",
              reportCount: { $sum: 1 },
              publishedCount: {
                $sum: { $cond: [{ $eq: ["$status", "Published"] }, 1, 0] },
              },
            },
          },
        ]),
        EntryModel.aggregate([
          {
            $group: {
              _id: "$clientId",
              totalDeliverables: { $sum: 1 },
              totalViews: { $sum: { $ifNull: [effectiveMetricExpr("views"), 0] } },
            },
          },
        ]),
      ]);

      const reportMap = new Map(reportAgg.map((r) => [String(r._id), r]));
      const entryMap = new Map(entryAgg.map((e) => [String(e._id), e]));

      return clients.map((client) => {
        const key = String(client._id);
        const rep = reportMap.get(key);
        const ent = entryMap.get(key);
        return {
          ...client,
          id: key,
          reportCount: rep?.reportCount || 0,
          publishedCount: rep?.publishedCount || 0,
          totalDeliverables: ent?.totalDeliverables || 0,
          totalViews: ent?.totalViews || 0,
        };
      });
    },

    async getClientById(clientId) {
      assertValidObjectId(clientId, "clientId");
      const client = await ClientModel.findById(clientId).lean();
      if (!client) throw httpError("Client not found", 404);

      const [reportCount, publishedCount, entryAgg] = await Promise.all([
        ReportModel.countDocuments({ clientId: client._id }),
        ReportModel.countDocuments({ clientId: client._id, status: "Published" }),
        EntryModel.aggregate([
          { $match: { clientId: client._id } },
          {
            $group: {
              _id: null,
              totalDeliverables: { $sum: 1 },
              totalViews: { $sum: { $ifNull: [effectiveMetricExpr("views"), 0] } },
            },
          },
        ]),
      ]);

      return {
        ...client,
        id: String(client._id),
        reportCount,
        publishedCount,
        totalDeliverables: entryAgg[0]?.totalDeliverables || 0,
        totalViews: entryAgg[0]?.totalViews || 0,
      };
    },

    async createClient(payload) {
      if (!payload?.name || !String(payload.name).trim()) {
        throw httpError("Client name is required.", 400);
      }
      const created = await ClientModel.create({
        name: String(payload.name).trim(),
        industry: payload.industry?.trim() || "Digital Marketing",
        contactName: payload.contactName?.trim() || "",
        contactEmail: payload.contactEmail?.trim() || "",
        accountManager: payload.accountManager?.trim() || "Unassigned",
        defaultProject:
          payload.defaultProject?.trim() || "Monthly Content Retainer",
        status: payload.status || "Active",
        billingType: payload.billingType || "Monthly Retainer",
        accentColor: payload.accentColor || "indigo",
      });
      return {
        ...created.toObject(),
        id: String(created._id),
        reportCount: 0,
        publishedCount: 0,
        totalDeliverables: 0,
        totalViews: 0,
      };
    },

    async updateClient(clientId, payload) {
      assertValidObjectId(clientId, "clientId");
      const allowed = {};
      for (const field of [
        "name",
        "industry",
        "contactName",
        "contactEmail",
        "accountManager",
        "defaultProject",
        "status",
        "billingType",
      ]) {
        if (payload[field] !== undefined) {
          allowed[field] =
            typeof payload[field] === "string"
              ? payload[field].trim()
              : payload[field];
        }
      }
      const updated = await ClientModel.findByIdAndUpdate(
        clientId,
        { $set: allowed },
        { new: true, runValidators: true }
      ).lean();
      if (!updated) throw httpError("Client not found", 404);
      return { ...updated, id: String(updated._id) };
    },

    async listReportsByClient(clientId, { status, search } = {}) {
      assertValidObjectId(clientId, "clientId");
      const client = await ClientModel.findById(clientId).lean();
      if (!client) throw httpError("Client not found", 404);

      const filter = { clientId: client._id };
      if (status && status !== "All") {
        filter.status = status;
      }
      if (search && search.trim()) {
        const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        filter.$or = [{ title: regex }, { projectName: regex }, { owner: regex }];
      }

      const reports = await ReportModel.find(filter)
        .sort({ updatedAt: -1 })
        .lean();

      const reportIds = reports.map((r) => r._id);
      const statsAgg =
        reportIds.length > 0
          ? await EntryModel.aggregate([
              { $match: { clientId: client._id, reportId: { $in: reportIds } } },
              {
                $group: {
                  _id: "$reportId",
                  totalEntries: { $sum: 1 },
                  reelsCount: {
                    $sum: { $cond: [{ $eq: ["$category", "Reel"] }, 1, 0] },
                  },
                  staticCount: {
                    $sum: {
                      $cond: [{ $eq: ["$category", "Static Post"] }, 1, 0],
                    },
                  },
                  totalViews: {
                    $sum: { $ifNull: [effectiveMetricExpr("views"), 0] },
                  },
                  viewsAvailableCount: {
                    $sum: {
                      $cond: [
                        { $ne: [effectiveMetricExpr("views"), null] },
                        1,
                        0,
                      ],
                    },
                  },
                  totalLikes: {
                    $sum: { $ifNull: [effectiveMetricExpr("likes"), 0] },
                  },
                  likesAvailableCount: {
                    $sum: {
                      $cond: [
                        { $ne: [effectiveMetricExpr("likes"), null] },
                        1,
                        0,
                      ],
                    },
                  },
                  totalShares: {
                    $sum: { $ifNull: [effectiveMetricExpr("shares"), 0] },
                  },
                  sharesAvailableCount: {
                    $sum: {
                      $cond: [
                        { $ne: [effectiveMetricExpr("shares"), null] },
                        1,
                        0,
                      ],
                    },
                  },
                  totalComments: {
                    $sum: { $ifNull: [effectiveMetricExpr("comments"), 0] },
                  },
                  commentsAvailableCount: {
                    $sum: {
                      $cond: [
                        { $ne: [effectiveMetricExpr("comments"), null] },
                        1,
                        0,
                      ],
                    },
                  },
                },
              },
            ])
          : [];

      const statsMap = new Map(statsAgg.map((s) => [String(s._id), s]));

      return reports.map((report) => {
        const st = statsMap.get(String(report._id));
        const rawCalculated = {
          totalEntries: st?.totalEntries || 0,
          reelsCount: st?.reelsCount || 0,
          staticCount: st?.staticCount || 0,
          totalViews: st?.viewsAvailableCount > 0 ? st.totalViews : null,
          totalLikes: st?.likesAvailableCount > 0 ? st.totalLikes : null,
          totalShares: st?.sharesAvailableCount > 0 ? st.totalShares : null,
          totalComments: st?.commentsAvailableCount > 0 ? st.totalComments : null,
        };
        const { stats, calculatedStats, metricOverrides } =
          resolveReportStatsWithOverrides(rawCalculated, report.metricOverrides);
        return {
          ...report,
          id: String(report._id),
          stats,
          calculatedStats,
          metricOverrides,
        };
      });
    },

    async getReportById(clientId, reportId) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");

      const report = await ReportModel.findOne({
        _id: reportId,
        clientId,
      }).lean();
      if (!report) throw httpError("Report not found for this client", 404);

      const rawCalculated = await aggregateEntryStats(EntryModel, {
        clientId: report.clientId,
        reportId: report._id,
      });
      const { stats, calculatedStats, metricOverrides } =
        resolveReportStatsWithOverrides(rawCalculated, report.metricOverrides);

      return {
        ...report,
        id: String(report._id),
        stats,
        calculatedStats,
        metricOverrides,
      };
    },

    async createReport(clientId, payload) {
      assertValidObjectId(clientId, "clientId");
      const client = await ClientModel.findById(clientId).lean();
      if (!client) throw httpError("Client not found", 404);

      if (!payload?.title || !String(payload.title).trim()) {
        throw httpError("Report title is required.", 400);
      }

      const periodStart = payload.periodStart
        ? new Date(payload.periodStart)
        : new Date();
      const periodEnd = payload.periodEnd
        ? new Date(payload.periodEnd)
        : new Date();

      if (Number.isNaN(periodStart.getTime()) || Number.isNaN(periodEnd.getTime())) {
        throw httpError("Invalid reporting period dates.", 400);
      }

      const status = payload.status === "Published" ? "Published" : "Draft";
      const token = generatePreviewToken(client.name);

      const report = await ReportModel.create({
        clientId: client._id,
        title: String(payload.title).trim(),
        projectName:
          payload.projectName?.trim() ||
          client.defaultProject ||
          "Campaign Delivery",
        owner: payload.owner?.trim() || client.accountManager || "Account Team",
        periodStart,
        periodEnd,
        summary: payload.summary?.trim() || "",
        status,
        publishedAt: status === "Published" ? new Date() : null,
        publicToken: token,
      });

      await TokenModel.create({
        token,
        clientId: client._id,
        reportId: report._id,
        isActive: true,
      });

      return { ...report.toObject(), id: String(report._id) };
    },

    async updateReport(clientId, reportId, payload) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");

      const existing = await ReportModel.findOne({
        _id: reportId,
        clientId,
      });
      if (!existing) throw httpError("Report not found for this client", 404);

      if (payload.title !== undefined) {
        if (!String(payload.title).trim()) {
          throw httpError("Report title cannot be empty.", 400);
        }
        existing.title = String(payload.title).trim();
      }
      if (payload.projectName !== undefined) {
        existing.projectName = String(payload.projectName).trim();
      }
      if (payload.owner !== undefined) {
        existing.owner = String(payload.owner).trim();
      }
      if (payload.summary !== undefined) {
        existing.summary = String(payload.summary).trim();
      }
      if (payload.periodStart !== undefined) {
        const d = new Date(payload.periodStart);
        if (Number.isNaN(d.getTime())) throw httpError("Invalid periodStart", 400);
        existing.periodStart = d;
      }
      if (payload.periodEnd !== undefined) {
        const d = new Date(payload.periodEnd);
        if (Number.isNaN(d.getTime())) throw httpError("Invalid periodEnd", 400);
        existing.periodEnd = d;
      }
      if (payload.status !== undefined) {
        if (!["Draft", "Published"].includes(payload.status)) {
          throw httpError("Invalid status; expected Draft or Published.", 400);
        }
        existing.status = payload.status;
        existing.publishedAt =
          payload.status === "Published"
            ? existing.publishedAt || new Date()
            : null;
      }

      await existing.save();
      return { ...existing.toObject(), id: String(existing._id) };
    },

    async updateReportTotals(
      clientId,
      reportId,
      payload = {},
      actor = {}
    ) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");

      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw httpError("Request body must be a JSON object.", 400);
      }

      const providedFields = REPORT_TOTAL_FIELDS.filter(
        (field) =>
          Object.prototype.hasOwnProperty.call(payload, field) &&
          payload[field] !== undefined
      );
      if (providedFields.length === 0) {
        throw httpError(
          "Provide at least one total field (totalViews, totalLikes, totalComments, totalShares).",
          400
        );
      }

      const existing = await ReportModel.findOne({
        _id: reportId,
        clientId,
      }).lean();
      if (!existing) {
        throw httpError("Report not found for this client", 404);
      }

      const currentOverrides = existing.metricOverrides || {};
      const nextOverrides = {
        totalViews: coerceNullableMetric(currentOverrides.totalViews),
        totalLikes: coerceNullableMetric(currentOverrides.totalLikes),
        totalComments: coerceNullableMetric(currentOverrides.totalComments),
        totalShares: coerceNullableMetric(currentOverrides.totalShares),
        updatedAt: new Date(),
        updatedBy:
          String(actor?.name || actor?.role || "super_admin").trim() ||
          "super_admin",
      };

      for (const field of providedFields) {
        nextOverrides[field] = parseMetricOverrideValue(payload[field], field);
      }

      const anyActiveOverride = REPORT_TOTAL_FIELDS.some(
        (field) => nextOverrides[field] !== null
      );
      if (!anyActiveOverride) {
        nextOverrides.updatedAt = null;
        nextOverrides.updatedBy = null;
      }

      const updatedDoc = await ReportModel.findOneAndUpdate(
        { _id: reportId, clientId },
        { $set: { metricOverrides: nextOverrides, updatedAt: new Date() } },
        { returnDocument: "after", new: true }
      );
      if (!updatedDoc) {
        throw httpError("Report not found for this client", 404);
      }

      return this.getReportById(clientId, reportId);
    },

    async togglePublish(clientId, reportId) {
      const report = await this.getReportById(clientId, reportId);
      const nextStatus = report.status === "Published" ? "Draft" : "Published";
      return this.updateReport(clientId, reportId, { status: nextStatus });
    },

    async regeneratePreviewToken(clientId, reportId) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");

      const [client, report] = await Promise.all([
        ClientModel.findById(clientId).lean(),
        ReportModel.findOne({ _id: reportId, clientId }),
      ]);
      if (!client) throw httpError("Client not found", 404);
      if (!report) throw httpError("Report not found for this client", 404);

      const newToken = generatePreviewToken(client.name);

      await TokenModel.updateMany(
        { reportId: report._id, isActive: true },
        { $set: { isActive: false, revokedAt: new Date() } }
      );

      await TokenModel.create({
        token: newToken,
        clientId: client._id,
        reportId: report._id,
        isActive: true,
      });

      report.publicToken = newToken;
      await report.save();

      return { ...report.toObject(), id: String(report._id) };
    },

    async listWorkEntries(
      clientId,
      reportId,
      {
        category,
        postType,
        status,
        dateFrom,
        dateTo,
        search,
        page = 1,
        limit = 50,
      } = {}
    ) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");

      const report = await ReportModel.findOne({
        _id: reportId,
        clientId,
      }).lean();
      if (!report) throw httpError("Report not found for this client", 404);

      const baseScope = { clientId: report.clientId, reportId: report._id };
      const filter = buildWorkEntryFilter(baseScope, {
        category,
        postType,
        status,
        dateFrom,
        dateTo,
        search,
      });

      const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
      const safeLimit = Math.min(
        200,
        Math.max(1, Number.parseInt(limit, 10) || 50)
      );
      const skip = (safePage - 1) * safeLimit;

      const [entries, total, categoryAgg] = await Promise.all([
        EntryModel.find(filter)
          .sort({ date: -1, createdAt: -1 })
          .skip(skip)
          .limit(safeLimit)
          .lean(),
        EntryModel.countDocuments(filter),
        EntryModel.aggregate([
          { $match: baseScope },
          { $group: { _id: "$category", count: { $sum: 1 } } },
        ]),
      ]);

      let reelCount = 0;
      let staticPostCount = 0;
      let allCount = 0;
      for (const row of categoryAgg) {
        allCount += row.count || 0;
        if (row._id === "Reel") reelCount = row.count || 0;
        else if (row._id === "Static Post") staticPostCount = row.count || 0;
      }

      return {
        entries: entries.map((e) => formatAdminWorkEntry(e)),
        pagination: {
          page: safePage,
          limit: safeLimit,
          total,
          totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        },
        counts: {
          all: allCount,
          reel: reelCount,
          staticPost: staticPostCount,
        },
      };
    },

    async updateWorkEntryMetrics(
      clientId,
      reportId,
      entryId,
      payload = {},
      actor = {}
    ) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");
      assertValidObjectId(entryId, "entryId");

      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw httpError("Request body must be a JSON object.", 400);
      }

      const providedFields = METRIC_FIELDS.filter(
        (field) =>
          Object.prototype.hasOwnProperty.call(payload, field) &&
          payload[field] !== undefined
      );
      if (providedFields.length === 0) {
        throw httpError(
          "Provide at least one metric field (views, likes, shares, comments).",
          400
        );
      }

      const existing = await EntryModel.findOne({
        _id: entryId,
        clientId,
        reportId,
      }).lean();
      if (!existing) {
        throw httpError("Work entry not found for this report.", 404);
      }

      const currentOverrides = existing.metricOverrides || {};
      const nextOverrides = {
        views: coerceNullableMetric(currentOverrides.views),
        likes: coerceNullableMetric(currentOverrides.likes),
        shares: coerceNullableMetric(currentOverrides.shares),
        comments: coerceNullableMetric(currentOverrides.comments),
        updatedAt: new Date(),
        updatedBy:
          String(actor?.name || actor?.role || "super_admin").trim() ||
          "super_admin",
      };

      for (const field of providedFields) {
        nextOverrides[field] = parseMetricOverrideValue(payload[field], field);
      }

      const anyActiveOverride = METRIC_FIELDS.some(
        (field) => nextOverrides[field] !== null
      );
      if (!anyActiveOverride) {
        nextOverrides.updatedAt = null;
        nextOverrides.updatedBy = null;
      }

      const updatedDoc = await EntryModel.findOneAndUpdate(
        { _id: entryId, clientId, reportId },
        { $set: { metricOverrides: nextOverrides } },
        { returnDocument: "after", new: true }
      );
      if (!updatedDoc) {
        throw httpError("Work entry not found for this report.", 404);
      }

      await ReportModel.updateOne(
        { _id: reportId, clientId },
        { $set: { updatedAt: new Date() } }
      );

      const plainUpdated = updatedDoc.toObject
        ? updatedDoc.toObject()
        : updatedDoc;
      return formatAdminWorkEntry(plainUpdated);
    },

    async refreshWorkEntryMetrics(clientId, reportId, entryId) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");
      assertValidObjectId(entryId, "entryId");

      const existing = await EntryModel.findOne({
        _id: entryId,
        clientId,
        reportId,
      }).lean();
      if (!existing) {
        throw httpError("Work entry not found for this report.", 404);
      }

      const result = await refreshSingleEntry(existing);
      const report = await this.getReportById(clientId, reportId);
      return { ...result, report };
    },

    async refreshEligibleReportMetrics(
      clientId,
      reportId,
      {
        category = "All",
        entryIds = null,
        limit = 25,
        afterId = null,
        onlyMissingViews = false,
        waveDelayMs = 50,
      } = {}
    ) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");
      if (afterId !== null && afterId !== undefined && afterId !== "") {
        assertValidObjectId(afterId, "afterId");
      }

      const reportExists = await ReportModel.findOne({
        _id: reportId,
        clientId,
      }).lean();
      if (!reportExists) {
        throw httpError("Report not found for this client", 404);
      }

      const safeLimit = Math.min(
        50,
        Math.max(1, Number.parseInt(limit, 10) || 25)
      );
      const effectiveCategory =
        category === "Static Post" ? "Static Post" : "Reel";
      const baseScope = {
        clientId,
        reportId,
        category: effectiveCategory,
        ...(onlyMissingViews ? { $or: [{ views: null }, { views: 2019 }] } : {}),
      };

      let targetDocs = [];
      let totalEligible = 0;
      let hasMore = false;
      let nextAfterId = null;

      if (Array.isArray(entryIds) && entryIds.length > 0) {
        const validIds = entryIds
          .filter((id) => mongoose.Types.ObjectId.isValid(id))
          .slice(0, 50);
        if (validIds.length === 0) {
          throw httpError("No valid work entry IDs provided for refresh.", 400);
        }
        targetDocs = await EntryModel.find({
          _id: { $in: validIds },
          clientId,
          reportId,
        })
          .sort({ _id: 1 })
          .lean();
        totalEligible = targetDocs.length;
      } else {
        const pageFilter = afterId
          ? { ...baseScope, _id: { $gt: new mongoose.Types.ObjectId(afterId) } }
          : baseScope;

        const [fetchedPool, totalCount] = await Promise.all([
          EntryModel.find(pageFilter)
            .sort({ _id: 1 })
            .limit(safeLimit + 1)
            .lean(),
          EntryModel.countDocuments(baseScope),
        ]);

        totalEligible = totalCount;
        hasMore = fetchedPool.length > safeLimit;
        targetDocs = hasMore ? fetchedPool.slice(0, safeLimit) : fetchedPool;
        nextAfterId =
          hasMore && targetDocs.length > 0
            ? String(targetDocs[targetDocs.length - 1]._id)
            : null;
      }

      const CONCURRENCY = 5;
      const results = new Array(targetDocs.length);
      for (let start = 0; start < targetDocs.length; start += CONCURRENCY) {
        const chunk = targetDocs.slice(start, start + CONCURRENCY);
        const waveResults = await Promise.all(
          chunk.map((doc) => refreshSingleEntry(doc))
        );
        for (let offset = 0; offset < waveResults.length; offset += 1) {
          results[start + offset] = waveResults[offset];
        }
        if (waveDelayMs > 0 && start + CONCURRENCY < targetDocs.length) {
          await new Promise((resolve) => setTimeout(resolve, waveDelayMs));
        }
      }

      let updatedCount = 0;
      let unavailableCount = 0;
      let failedCount = 0;
      const refreshedEntries = [];

      for (const res of results) {
        if (res.entry) refreshedEntries.push(res.entry);
        if (!res.refreshed) {
          failedCount += 1;
        } else if (typeof res.entry?.views !== "number") {
          unavailableCount += 1;
        } else {
          updatedCount += 1;
        }
      }

      const [remainingEligible, report] = await Promise.all([
        EntryModel.countDocuments({
          clientId,
          reportId,
          category: "Reel",
          $or: [{ views: null }, { views: 2019 }],
        }),
        this.getReportById(clientId, reportId),
      ]);

      return {
        processed: results.length,
        updatedCount,
        unavailableCount,
        failedCount,
        totalEligible,
        remainingEligible,
        hasMore,
        nextAfterId,
        results: results.map((r) => ({
          entryId: r.entry?.id,
          postUrl: r.entry?.postUrl,
          refreshed: r.refreshed,
          updated: r.updated,
          views: r.entry?.views ?? null,
          likes: r.entry?.likes ?? null,
          comments: r.entry?.comments ?? null,
          shares: r.entry?.shares ?? null,
          errorCode: r.errorCode || null,
          message: r.message || null,
        })),
        entries: refreshedEntries,
        report,
      };
    },

    async exportWorkEntriesCsv(clientId, reportId, filters = {}) {
      const { entries } = await this.listWorkEntries(clientId, reportId, {
        ...filters,
        page: 1,
        limit: 20000,
      });
      return serializeWorkEntriesToCsv(entries);
    },

    async deleteWorkEntries(clientId, reportId, entryIds = []) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");
      const validIds = (entryIds || []).filter((id) =>
        mongoose.Types.ObjectId.isValid(id)
      );
      if (validIds.length === 0) {
        throw httpError("No valid entry IDs provided.", 400);
      }

      const result = await EntryModel.deleteMany({
        _id: { $in: validIds },
        clientId,
        reportId,
      });
      return { deletedCount: result.deletedCount || 0 };
    },

    async getPublicReportByToken(
      token,
      {
        allowDraftPreview = false,
        page = 1,
        limit = 12,
        category,
        dateFrom,
        dateTo,
        search,
      } = {}
    ) {
      if (!token || typeof token !== "string") {
        throw httpError("Preview token is required.", 400);
      }

      const tokenDoc = await TokenModel.findOne({ token }).lean();
      if (tokenDoc && !tokenDoc.isActive) {
        throw httpError(
          "This client preview link has been revoked or replaced by a newer link.",
          410
        );
      }
      if (tokenDoc?.expiresAt && new Date(tokenDoc.expiresAt) < new Date()) {
        throw httpError("This client preview link has expired.", 410);
      }

      const report = tokenDoc
        ? await ReportModel.findById(tokenDoc.reportId).lean()
        : await ReportModel.findOne({ publicToken: token }).lean();

      if (!report) {
        throw httpError("Client report link is invalid or does not exist.", 404);
      }

      if (report.status !== "Published" && !allowDraftPreview) {
        throw httpError(
          "This report is currently in Draft status and has not been published for client access.",
          403
        );
      }

      const filteredScope = buildWorkEntryFilter(
        { clientId: report.clientId, reportId: report._id },
        { category, dateFrom, dateTo, search }
      );

      const [client, entriesResult, rawStats] = await Promise.all([
        ClientModel.findById(report.clientId).lean(),
        this.listWorkEntries(String(report.clientId), String(report._id), {
          page,
          limit,
          category,
          dateFrom,
          dateTo,
          search,
        }),
        aggregateEntryStats(EntryModel, filteredScope),
      ]);

      const isUnfiltered =
        (!category || category === "All") &&
        !dateFrom &&
        !dateTo &&
        !(search && String(search).trim());
      const stats = isUnfiltered
        ? resolveReportStatsWithOverrides(rawStats, report.metricOverrides).stats
        : rawStats;

      // Strip internal database IDs and import metadata before returning public payload
      const publicEntries = entriesResult.entries.map((entry, idx) => ({
        key:
          entry.normalizedUrl ||
          entry.postUrl ||
          `${entry.pagePostId || "post"}_${idx}`,
        postUrl: entry.postUrl,
        platform: entry.platform,
        deliverable: entry.deliverable,
        caption: entry.caption || "",
        thumbnail: sanitizePublicThumbnail(entry.thumbnail),
        date: entry.date,
        category: entry.category,
        pagePostId: entry.pagePostId || "",
        page: entry.page || "",
        views: typeof entry.views === "number" ? entry.views : null,
        likes: typeof entry.likes === "number" ? entry.likes : null,
        shares: typeof entry.shares === "number" ? entry.shares : null,
        comments: typeof entry.comments === "number" ? entry.comments : null,
        status: entry.status,
        metricStatus: entry.metricStatus || "unavailable",
        metricDetails: entry.metricDetails || {},
        lastUpdatedAt:
          entry.metricOverrides?.updatedAt ||
          entry.lastUpdatedAt ||
          entry.updatedAt ||
          null,
      }));

      return {
        report: {
          title: report.title,
          projectName: report.projectName,
          owner: report.owner,
          periodStart: report.periodStart,
          periodEnd: report.periodEnd,
          summary: report.summary,
          status: report.status,
          publishedAt: report.publishedAt,
          updatedAt: report.updatedAt,
        },
        client: client
          ? {
              name: client.name,
              industry: client.industry,
              accountManager: client.accountManager,
              billingType: client.billingType,
            }
          : null,
        entries: publicEntries,
        pagination: {
          ...entriesResult.pagination,
          hasMore:
            entriesResult.pagination.page < entriesResult.pagination.totalPages,
        },
        counts: entriesResult.counts,
        stats,
      };
    },

    async exportPublicReportCsv(token, filters = {}) {
      const data = await this.getPublicReportByToken(token, {
        ...filters,
        page: 1,
        limit: 20000,
      });
      return {
        reportTitle: data.report.title,
        csv: serializeWorkEntriesToCsv(data.entries),
      };
    },
  };
}

export const reportService = createReportService();
