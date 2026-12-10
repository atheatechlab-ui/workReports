import crypto from "crypto";
import mongoose from "mongoose";
import { env, isTestRuntime } from "../config/env.js";
import { Client } from "../models/Client.js";
import { Report } from "../models/Report.js";
import { ClientPreviewToken } from "../models/ClientPreviewToken.js";
import { WorkEntry } from "../models/WorkEntry.js";
import { serializeWorkEntriesToCsv } from "../utils/csvExport.js";
import { MetaApiService } from "./metaApiService.js";
import {
  extractInstagramShortcode,
  normalizeSocialUrl,
} from "../utils/urlNormalizer.js";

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

function resolveOrganizationObjectId(organizationId) {
  if (organizationId === undefined) return null;
  const raw = String(organizationId || "").trim();
  if (!raw || !mongoose.Types.ObjectId.isValid(raw)) {
    throw httpError("Forbidden: valid organization membership required.", 403);
  }
  return new mongoose.Types.ObjectId(raw);
}

function withOrgScope(baseFilter = {}, organizationId = undefined) {
  const orgObjId = resolveOrganizationObjectId(organizationId);
  return orgObjId ? { ...baseFilter, organizationId: orgObjId } : { ...baseFilter };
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

export function resolveViewsContentId(entry = {}) {
  const url = entry.canonicalUrl || entry.normalizedUrl || entry.postUrl || "";
  if (entry.platform === "Instagram") {
    return extractInstagramShortcode(url) || entry.pagePostId || String(entry._id || "");
  }
  return entry.pagePostId || url || String(entry._id || "");
}

export function isViewsEntryFresh(
  entry = {},
  {
    staleAfterHours = env.viewsSync?.staleAfterHours ?? 24,
    nowMs = Date.now(),
  } = {}
) {
  const staleMs = Math.max(1, staleAfterHours) * 3600 * 1000;
  const captionLower = String(entry?.caption || "").trim().toLowerCase();
  const isPolluted = entry?.views === 2019 || captionLower === "popular videos";
  if (isPolluted) return false;

  const refDateRaw = entry?.fetchedAt || entry?.lastUpdatedAt;
  const refTime = refDateRaw ? new Date(refDateRaw).getTime() : 0;
  const withinWindow =
    Number.isFinite(refTime) && refTime > 0 && nowMs - refTime <= staleMs;

  if (entry?.category === "Static Post") {
    const viewStatus = entry?.metricDetails?.views?.status;
    if (viewStatus === "not_applicable") {
      return refTime ? withinWindow : true;
    }
    return (
      typeof entry?.views === "number" &&
      Number.isFinite(entry.views) &&
      viewStatus === "verified" &&
      withinWindow
    );
  }

  return (
    typeof entry?.views === "number" &&
    Number.isFinite(entry.views) &&
    entry?.metricDetails?.views?.status === "verified" &&
    withinWindow
  );
}

export function isEntryAttemptInCooldown(
  entry = {},
  {
    attemptCooldownMinutes = env.viewsSync?.attemptCooldownMinutes ?? 60,
    nowMs = Date.now(),
  } = {}
) {
  const attemptedRaw = entry?.metricDetails?.views?.attemptedAt;
  if (!attemptedRaw) return false;
  const attemptedMs = new Date(attemptedRaw).getTime();
  if (!Number.isFinite(attemptedMs) || attemptedMs <= 0) return false;
  return nowMs - attemptedMs < Math.max(1, attemptCooldownMinutes) * 60 * 1000;
}

export function createReportService(models = {}) {
  const ClientModel = models.Client || Client;
  const ReportModel = models.Report || Report;
  const TokenModel = models.ClientPreviewToken || ClientPreviewToken;
  const EntryModel = models.WorkEntry || WorkEntry;
  const metaFetcher = models.metaApiService || new MetaApiService();
  const refreshLogger = models.logger || null;
  const inFlightEntryPromises = new Map();
  const inFlightReportSyncs = new Map();
  const recentRefreshLogs = [];
  const MAX_REFRESH_LOGS = 200;

  function recordRefreshLog(entryLog) {
    const record = {
      event: "views_refresh_attempt",
      ...entryLog,
    };
    recentRefreshLogs.push(record);
    if (recentRefreshLogs.length > MAX_REFRESH_LOGS) {
      recentRefreshLogs.shift();
    }
    if (refreshLogger) {
      refreshLogger.log(JSON.stringify(record));
    } else if (!isTestRuntime()) {
      console.log(JSON.stringify(record));
    }
  }

  function resolveViewsOrPreserve(fetchedVal, existingVal, clearPolluted = false) {
    if (typeof fetchedVal === "number" && Number.isFinite(fetchedVal)) {
      return Math.trunc(fetchedVal);
    }
    if (clearPolluted) return null;
    return typeof existingVal === "number" && Number.isFinite(existingVal)
      ? Math.trunc(existingVal)
      : null;
  }

  async function acquireReportSyncLock(reportId, ownerTag = "worker") {
    const idStr = String(reportId);
    if (inFlightReportSyncs.has(idStr)) {
      return { acquired: false, reason: "already_running_in_process" };
    }
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 5 * 60 * 1000);
    if (typeof ReportModel?.findOneAndUpdate === "function") {
      try {
        const lockedDoc = await ReportModel.findOneAndUpdate(
          {
            _id: reportId,
            $or: [
              { "viewsSyncLock.expiresAt": null },
              { "viewsSyncLock.expiresAt": { $exists: false } },
              { "viewsSyncLock.expiresAt": { $lte: now } },
            ],
          },
          {
            $set: {
              viewsSyncLock: {
                lockedBy: ownerTag,
                lockedAt: now,
                expiresAt,
              },
            },
          },
          { returnDocument: "after", new: true }
        );
        if (!lockedDoc) {
          return { acquired: false, reason: "locked_by_another_worker" };
        }
      } catch {
        // Lightweight unit-test mocks without schema lock fields fall back cleanly to in-process lock.
      }
    }
    inFlightReportSyncs.set(idStr, { ownerTag, startedAt: now });
    return { acquired: true, ownerTag };
  }

  async function releaseReportSyncLock(reportId, ownerTag = "worker") {
    const idStr = String(reportId);
    inFlightReportSyncs.delete(idStr);
    if (typeof ReportModel?.updateOne === "function") {
      try {
        await ReportModel.updateOne(
          { _id: reportId, "viewsSyncLock.lockedBy": ownerTag },
          {
            $set: {
              viewsSyncLock: { lockedBy: "", lockedAt: null, expiresAt: null },
            },
          }
        );
      } catch {
        // Ignore cleanup errors on lightweight test mocks.
      }
    }
  }

  async function refreshSingleEntry(existing, options = {}) {
    const entryKey = String(existing._id || existing.id || "");
    if (entryKey && inFlightEntryPromises.has(entryKey)) {
      return inFlightEntryPromises.get(entryKey);
    }

    const executeRefresh = async () => {
      const {
        force = true,
        allowApifyFallback = false,
        staleAfterHours = env.viewsSync?.staleAfterHours ?? 24,
        apifyPrefetched = null,
        syncSource = "manual",
      } = options;

      const contentId = resolveViewsContentId(existing);
      const attemptTime = new Date();

      if (!force && isViewsEntryFresh(existing, { staleAfterHours, nowMs: attemptTime.getTime() })) {
        return {
          refreshed: true,
          updated: false,
          skippedFresh: true,
          entry: formatAdminWorkEntry(existing),
        };
      }

      const normalizedUrl =
        existing.canonicalUrl ||
        existing.normalizedUrl ||
        normalizeSocialUrl(existing.postUrl).normalizedUrl ||
        existing.postUrl;

      let fetched = null;
      if (apifyPrefetched && typeof apifyPrefetched.views === "number") {
        fetched = {
          views: apifyPrefetched.views,
          dataSource: apifyPrefetched.source || "Apify Instagram Reel Play Count",
          metricDetails: {
            views: {
              status: "verified",
              reason: "",
            },
          },
          fetchedAt: attemptTime,
        };
      } else {
        try {
          fetched = await metaFetcher.fetchPostMetrics({
            normalizedUrl,
            platform: existing.platform,
            inferredCategory: existing.category,
            pageName: existing.page,
            pagePostId: existing.pagePostId,
            skipOptionalMetadata: true,
            allowApifyFallback,
          });
        } catch (err) {
          const errorCode = err.code || "REFRESH_FAILED";
          const reason = err.message || "Could not refresh live views.";
          const preservedValidViews =
            typeof existing.views === "number" &&
            Number.isFinite(existing.views) &&
            existing.views !== 2019;

          const existingDetails =
            existing.metricDetails && typeof existing.metricDetails === "object"
              ? { ...existing.metricDetails }
              : {};
          const prevViewDetails =
            existingDetails.views && typeof existingDetails.views === "object"
              ? existingDetails.views
              : {};

          const failureViewsDetail = {
            ...prevViewDetails,
            status: preservedValidViews
              ? prevViewDetails.status === "verified"
                ? "verified"
                : "failed"
              : "failed",
            reason,
            platform: existing.platform,
            contentType: existing.category,
            contentId,
            source: existing.dataSource || prevViewDetails.source || "",
            errorCode,
            attemptedAt: attemptTime,
          };

          // Persist attempt metadata & cooldown timestamp without ever clobbering valid existing Views, Likes, or Comments.
          let latestDoc = existing;
          try {
            const persisted = await EntryModel.findOneAndUpdate(
              {
                _id: existing._id,
                clientId: existing.clientId,
                reportId: existing.reportId,
              },
              {
                $set: {
                  "metricDetails.views": failureViewsDetail,
                  lastUpdatedAt: attemptTime,
                },
              },
              { returnDocument: "after", new: true }
            );
            if (persisted) {
              latestDoc = persisted.toObject ? persisted.toObject() : persisted;
            }
          } catch {
            // Keep existing doc if minimal test mock does not handle nested path updates.
          }

          recordRefreshLog({
            platform: existing.platform,
            contentType: existing.category,
            contentId,
            entryId: entryKey,
            reportId: String(existing.reportId || ""),
            source: failureViewsDetail.source || syncSource,
            attemptedAt: attemptTime.toISOString(),
            success: false,
            views: coerceNullableMetric(existing.views),
            preservedExistingViews: preservedValidViews,
            errorCode,
            reason,
          });

          return {
            refreshed: false,
            updated: false,
            preservedExistingViews: preservedValidViews,
            errorCode,
            message: reason,
            entry: formatAdminWorkEntry(latestDoc),
          };
        }
      }

      const now = fetched.fetchedAt ? new Date(fetched.fetchedAt) : attemptTime;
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
      const resolvedSource =
        fetched.dataSource || rawViewsDetail.source || existing.dataSource || "";
      const keptExistingOnUnavailable =
        isReel && fetched.views === null && typeof nextViews === "number";

      let nextViewsDetail;
      if (keptExistingOnUnavailable) {
        nextViewsDetail = {
          status: "unavailable",
          reason:
            rawViewsDetail.reason ||
            "Retained existing Views; Instagram Reels Grid unavailable for verification.",
          platform: existing.platform,
          contentType: existing.category,
          contentId,
          source: existing.dataSource || resolvedSource,
          errorCode:
            rawViewsDetail.errorCode || fetched.gridErrorCode || "VIEWS_UNAVAILABLE",
          attemptedAt: attemptTime,
        };
      } else if (typeof nextViews === "number") {
        nextViewsDetail = {
          status: "verified",
          reason: rawViewsDetail.reason || "",
          platform: existing.platform,
          contentType: existing.category,
          contentId,
          source: resolvedSource,
          errorCode: "",
          attemptedAt: attemptTime,
        };
      } else if (!isReel) {
        nextViewsDetail = {
          status: "not_applicable",
          reason:
            rawViewsDetail.reason ||
            "Views are not provided by the platform for static posts.",
          platform: existing.platform,
          contentType: existing.category,
          contentId,
          source: resolvedSource,
          errorCode: "",
          attemptedAt: attemptTime,
        };
      } else {
        nextViewsDetail = {
          status: rawViewsDetail.status || "unavailable",
          reason: rawViewsDetail.reason || "Video view count unavailable.",
          platform: existing.platform,
          contentType: existing.category,
          contentId,
          source: resolvedSource,
          errorCode:
            rawViewsDetail.errorCode || fetched.gridErrorCode || "VIEWS_UNAVAILABLE",
          attemptedAt: attemptTime,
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
      // Preserve prior verified fetchedAt/dataSource if a live Reel check returned unavailable while keeping existing valid views.
      const effectiveFetchedAt = keptExistingOnUnavailable
        ? existing.fetchedAt || now
        : now;
      const effectiveDataSource = keptExistingOnUnavailable
        ? existing.dataSource || resolvedSource
        : resolvedSource;

      const updatedDoc = await EntryModel.findOneAndUpdate(
        { _id: existing._id, clientId: existing.clientId, reportId: existing.reportId },
        {
          $set: {
            ...(fetched.canonicalUrl && !existing.canonicalUrl
              ? { canonicalUrl: fetched.canonicalUrl }
              : {}),
            views: nextViews,
            dataSource: effectiveDataSource,
            metricStatus: nextMetricStatus,
            metricDetails: nextMetricDetails,
            fetchedAt: effectiveFetchedAt,
            lastUpdatedAt: attemptTime,
          },
        },
        { returnDocument: "after", new: true }
      );

      await ReportModel.updateOne(
        { _id: existing.reportId, clientId: existing.clientId },
        { $set: { updatedAt: attemptTime } }
      );

      const plainUpdated = updatedDoc?.toObject
        ? updatedDoc.toObject()
        : updatedDoc || existing;

      recordRefreshLog({
        platform: existing.platform,
        contentType: existing.category,
        contentId,
        entryId: entryKey,
        reportId: String(existing.reportId || ""),
        source: effectiveDataSource || syncSource,
        attemptedAt: attemptTime.toISOString(),
        success: !isReel || typeof fetched.views === "number",
        views: coerceNullableMetric(plainUpdated?.views),
        preservedExistingViews: keptExistingOnUnavailable,
        errorCode: nextViewsDetail.errorCode || null,
        reason: nextViewsDetail.reason || "",
      });

      return {
        refreshed: true,
        updated: true,
        preservedExistingViews: keptExistingOnUnavailable,
        entry: formatAdminWorkEntry(plainUpdated),
      };
    };

    const runPromise = executeRefresh().finally(() => {
      if (entryKey && inFlightEntryPromises.get(entryKey) === runPromise) {
        inFlightEntryPromises.delete(entryKey);
      }
    });
    if (entryKey) {
      inFlightEntryPromises.set(entryKey, runPromise);
    }
    return runPromise;
  }

  return {
    async listClients({ organizationId } = {}) {
      const orgObjId = resolveOrganizationObjectId(organizationId);
      const clientFilter = orgObjId ? { organizationId: orgObjId } : {};
      const clients = await ClientModel.find(clientFilter)
        .sort({ createdAt: -1 })
        .lean();

      if (clients.length === 0) {
        return [];
      }

      const clientIds = clients.map((c) => c._id);
      const reportMatch = orgObjId
        ? { organizationId: orgObjId, clientId: { $in: clientIds } }
        : { clientId: { $in: clientIds } };

      const [reportAgg, entryAgg] = await Promise.all([
        ReportModel.aggregate([
          { $match: reportMatch },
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
          { $match: { clientId: { $in: clientIds } } },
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

    async getClientById(clientId, { organizationId } = {}) {
      assertValidObjectId(clientId, "clientId");
      const client = await ClientModel.findOne(
        withOrgScope({ _id: clientId }, organizationId)
      ).lean();
      if (!client) throw httpError("Client not found", 404);

      const reportScope = withOrgScope({ clientId: client._id }, organizationId);
      const [reportCount, publishedCount, entryAgg] = await Promise.all([
        ReportModel.countDocuments(reportScope),
        ReportModel.countDocuments({ ...reportScope, status: "Published" }),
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

    async createClient(payload, { organizationId, createdByUid = "" } = {}) {
      if (!payload?.name || !String(payload.name).trim()) {
        throw httpError("Client name is required.", 400);
      }
      const orgObjId = resolveOrganizationObjectId(organizationId);
      const created = await ClientModel.create({
        ...(orgObjId ? { organizationId: orgObjId } : {}),
        createdByUid: String(createdByUid || "").trim(),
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

    async updateClient(clientId, payload, { organizationId } = {}) {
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
      const updatedDoc = await ClientModel.findOneAndUpdate(
        withOrgScope({ _id: clientId }, organizationId),
        { $set: allowed },
        { returnDocument: "after", new: true, runValidators: true }
      );
      if (!updatedDoc) throw httpError("Client not found", 404);
      const updated = updatedDoc.toObject ? updatedDoc.toObject() : updatedDoc;
      return { ...updated, id: String(updated._id) };
    },

    async listReportsByClient(clientId, { status, search, organizationId } = {}) {
      assertValidObjectId(clientId, "clientId");
      const client = await ClientModel.findOne(
        withOrgScope({ _id: clientId }, organizationId)
      ).lean();
      if (!client) throw httpError("Client not found", 404);

      const filter = withOrgScope({ clientId: client._id }, organizationId);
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

    async getReportById(clientId, reportId, { organizationId } = {}) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");

      const [client, report] = await Promise.all([
        ClientModel.findOne(withOrgScope({ _id: clientId }, organizationId))
          .select("_id")
          .lean(),
        ReportModel.findOne(
          withOrgScope({ _id: reportId, clientId }, organizationId)
        ).lean(),
      ]);
      if (!client) throw httpError("Client not found", 404);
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

    async createReport(
      clientId,
      payload,
      { organizationId, createdByUid = "" } = {}
    ) {
      assertValidObjectId(clientId, "clientId");
      const orgObjId = resolveOrganizationObjectId(organizationId);
      const client = await ClientModel.findOne(
        withOrgScope({ _id: clientId }, organizationId)
      ).lean();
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
      const resolvedOrgId = client.organizationId || orgObjId || null;

      const report = await ReportModel.create({
        ...(resolvedOrgId ? { organizationId: resolvedOrgId } : {}),
        createdByUid: String(createdByUid || "").trim(),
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
        ...(resolvedOrgId ? { organizationId: resolvedOrgId } : {}),
        clientId: client._id,
        reportId: report._id,
        isActive: true,
      });

      return { ...report.toObject(), id: String(report._id) };
    },

    async updateReport(clientId, reportId, payload, { organizationId } = {}) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");

      const existing = await ReportModel.findOne(
        withOrgScope({ _id: reportId, clientId }, organizationId)
      );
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

      const existing = await ReportModel.findOne(
        withOrgScope({ _id: reportId, clientId }, actor?.organizationId)
      ).lean();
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
        withOrgScope({ _id: reportId, clientId }, actor?.organizationId),
        { $set: { metricOverrides: nextOverrides, updatedAt: new Date() } },
        { returnDocument: "after", new: true }
      );
      if (!updatedDoc) {
        throw httpError("Report not found for this client", 404);
      }

      return this.getReportById(clientId, reportId, {
        organizationId: actor?.organizationId,
      });
    },

    async togglePublish(clientId, reportId, { organizationId } = {}) {
      const report = await this.getReportById(clientId, reportId, {
        organizationId,
      });
      const nextStatus = report.status === "Published" ? "Draft" : "Published";
      return this.updateReport(
        clientId,
        reportId,
        { status: nextStatus },
        { organizationId }
      );
    },

    async regeneratePreviewToken(clientId, reportId, { organizationId } = {}) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");

      const [client, report] = await Promise.all([
        ClientModel.findOne(withOrgScope({ _id: clientId }, organizationId)).lean(),
        ReportModel.findOne(
          withOrgScope({ _id: reportId, clientId }, organizationId)
        ),
      ]);
      if (!client) throw httpError("Client not found", 404);
      if (!report) throw httpError("Report not found for this client", 404);

      const newToken = generatePreviewToken(client.name);
      const resolvedOrgId = client.organizationId || report.organizationId || null;

      await TokenModel.updateMany(
        { reportId: report._id, isActive: true },
        { $set: { isActive: false, revokedAt: new Date() } }
      );

      await TokenModel.create({
        token: newToken,
        ...(resolvedOrgId ? { organizationId: resolvedOrgId } : {}),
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
        organizationId,
      } = {}
    ) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");

      const [client, report] = await Promise.all([
        ClientModel.findOne(withOrgScope({ _id: clientId }, organizationId))
          .select("_id")
          .lean(),
        ReportModel.findOne(
          withOrgScope({ _id: reportId, clientId }, organizationId)
        ).lean(),
      ]);
      if (!client) throw httpError("Client not found", 404);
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

      const [client, reportExists, existing] = await Promise.all([
        ClientModel.findOne(withOrgScope({ _id: clientId }, actor?.organizationId))
          .select("_id")
          .lean(),
        ReportModel.findOne(
          withOrgScope({ _id: reportId, clientId }, actor?.organizationId)
        )
          .select("_id")
          .lean(),
        EntryModel.findOne({
          _id: entryId,
          clientId,
          reportId,
        }).lean(),
      ]);
      if (!client || !reportExists) {
        throw httpError("Report not found for this client", 404);
      }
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

    async refreshWorkEntryMetrics(
      clientId,
      reportId,
      entryId,
      {
        organizationId,
        allowApifyFallback,
        force = true,
        staleAfterHours = env.viewsSync?.staleAfterHours ?? 24,
      } = {}
    ) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");
      assertValidObjectId(entryId, "entryId");

      const [client, reportExists, existing] = await Promise.all([
        ClientModel.findOne(withOrgScope({ _id: clientId }, organizationId))
          .select("_id")
          .lean(),
        ReportModel.findOne(
          withOrgScope({ _id: reportId, clientId }, organizationId)
        )
          .select("_id")
          .lean(),
        EntryModel.findOne({
          _id: entryId,
          clientId,
          reportId,
        }).lean(),
      ]);
      if (!client || !reportExists) {
        throw httpError("Report not found for this client", 404);
      }
      if (!existing) {
        throw httpError("Work entry not found for this report.", 404);
      }

      const needsViewsRepair =
        existing.category === "Reel" &&
        (existing.views === null ||
          existing.views === 2019 ||
          !isViewsEntryFresh(existing, { staleAfterHours }));
      const resolvedAllowApify =
        typeof allowApifyFallback === "boolean"
          ? allowApifyFallback
          : Boolean(
              env.viewsSync?.enableApifyFallback &&
                existing.platform === "Instagram" &&
                needsViewsRepair
            );

      const result = await refreshSingleEntry(existing, {
        force,
        allowApifyFallback: resolvedAllowApify,
        staleAfterHours,
        syncSource: "manual_single",
      });
      const report = await this.getReportById(clientId, reportId, {
        organizationId,
      });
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
        mode = "manual",
        reuseFresh = false,
        allowApifyFallback = false,
        staleAfterHours = env.viewsSync?.staleAfterHours ?? 24,
        attemptCooldownMinutes = env.viewsSync?.attemptCooldownMinutes ?? 60,
        respectCooldown = false,
        waveDelayMs = 50,
        organizationId,
      } = {}
    ) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");
      if (afterId !== null && afterId !== undefined && afterId !== "") {
        assertValidObjectId(afterId, "afterId");
      }

      const [client, reportExists] = await Promise.all([
        ClientModel.findOne(withOrgScope({ _id: clientId }, organizationId))
          .select("_id")
          .lean(),
        ReportModel.findOne(
          withOrgScope({ _id: reportId, clientId }, organizationId)
        ).lean(),
      ]);
      if (!client || !reportExists) {
        throw httpError("Report not found for this client", 404);
      }

      const safeLimit = Math.min(
        50,
        Math.max(1, Number.parseInt(limit, 10) || 25)
      );
      const effectiveCategory =
        category === "Static Post" ? "Static Post" : "Reel";
      const isAutoStaleMode = mode === "missing_or_stale";
      const nowMs = Date.now();
      const staleCutoff = new Date(
        nowMs - Math.max(1, staleAfterHours) * 3600 * 1000
      );
      const cooldownCutoff = new Date(
        nowMs - Math.max(1, attemptCooldownMinutes) * 60 * 1000
      );

      const scopeClauses = [
        { clientId, reportId, category: effectiveCategory },
      ];
      if (isAutoStaleMode) {
        scopeClauses.push({
          $or: [
            { views: null },
            { views: 2019 },
            { caption: /^popular videos$/i },
            { "metricDetails.views.status": { $ne: "verified" } },
            { fetchedAt: null },
            { fetchedAt: { $lt: staleCutoff } },
          ],
        });
        if (respectCooldown) {
          scopeClauses.push({
            $or: [
              { "metricDetails.views.attemptedAt": null },
              { "metricDetails.views.attemptedAt": { $exists: false } },
              { "metricDetails.views.attemptedAt": { $lt: cooldownCutoff } },
            ],
          });
        }
      } else if (onlyMissingViews) {
        scopeClauses.push({ $or: [{ views: null }, { views: 2019 }] });
      }
      const baseScope =
        scopeClauses.length === 1 ? scopeClauses[0] : { $and: scopeClauses };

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
          ? scopeClauses.length === 1
            ? { ...baseScope, _id: { $gt: new mongoose.Types.ObjectId(afterId) } }
            : { $and: [...scopeClauses, { _id: { $gt: new mongoose.Types.ObjectId(afterId) } }] }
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

      const shouldSkipFresh = Boolean(reuseFresh || isAutoStaleMode);
      const CONCURRENCY = 5;
      const results = new Array(targetDocs.length);
      for (let start = 0; start < targetDocs.length; start += CONCURRENCY) {
        const chunk = targetDocs.slice(start, start + CONCURRENCY);
        const waveResults = await Promise.all(
          chunk.map((doc) =>
            refreshSingleEntry(doc, {
              force: !shouldSkipFresh,
              allowApifyFallback: false,
              staleAfterHours,
              syncSource: isAutoStaleMode ? "auto_batch" : "manual_batch",
            })
          )
        );
        for (let offset = 0; offset < waveResults.length; offset += 1) {
          results[start + offset] = waveResults[offset];
        }
        if (waveDelayMs > 0 && start + CONCURRENCY < targetDocs.length) {
          await new Promise((resolve) => setTimeout(resolve, waveDelayMs));
        }
      }

      // Batched single-run Apify fallback ONLY for IG Reels still missing/stale after official Graph & Reels Grid
      let apifyResolvedCount = 0;
      if (allowApifyFallback) {
        const missingIgItems = [];
        for (let idx = 0; idx < targetDocs.length; idx += 1) {
          const doc = targetDocs[idx];
          const res = results[idx];
          if (
            doc.platform === "Instagram" &&
            doc.category === "Reel" &&
            !res?.skippedFresh &&
            (typeof res?.entry?.views !== "number" ||
              res?.entry?.views === 2019 ||
              String(doc.caption || "").trim().toLowerCase() === "popular videos")
          ) {
            const shortcode = extractInstagramShortcode(
              doc.normalizedUrl || doc.postUrl || ""
            );
            if (shortcode) {
              missingIgItems.push({
                idx,
                doc,
                shortcode,
                postUrl:
                  doc.normalizedUrl ||
                  doc.postUrl ||
                  `https://www.instagram.com/reel/${shortcode}/`,
              });
            }
          }
        }

        if (missingIgItems.length > 0 && typeof metaFetcher.fetchInstagramReelsViaApify === "function") {
          const apifyBatch = await metaFetcher.fetchInstagramReelsViaApify(
            missingIgItems.map(({ shortcode, postUrl }) => ({ shortcode, postUrl }))
          );
          if (apifyBatch?.resultsByShortcode?.size > 0) {
            for (const item of missingIgItems) {
              const apifyMatch = apifyBatch.resultsByShortcode.get(item.shortcode);
              if (apifyMatch && typeof apifyMatch.views === "number") {
                const updatedRes = await refreshSingleEntry(item.doc, {
                  force: true,
                  apifyPrefetched: apifyMatch,
                  staleAfterHours,
                  syncSource: isAutoStaleMode ? "auto_apify_batch" : "manual_apify_batch",
                });
                results[item.idx] = updatedRes;
                if (updatedRes.updated && typeof updatedRes.entry?.views === "number") {
                  apifyResolvedCount += 1;
                }
              }
            }
          }
        }
      }

      let updatedCount = 0;
      let unavailableCount = 0;
      let failedCount = 0;
      let skippedFreshCount = 0;
      const refreshedEntries = [];

      for (const res of results) {
        if (res.entry) refreshedEntries.push(res.entry);
        if (res.skippedFresh) {
          skippedFreshCount += 1;
        } else if (!res.refreshed) {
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
        this.getReportById(clientId, reportId, { organizationId }),
      ]);

      return {
        processed: results.length,
        updatedCount,
        unavailableCount,
        failedCount,
        skippedFreshCount,
        apifyResolvedCount,
        totalEligible,
        remainingEligible,
        hasMore,
        nextAfterId,
        results: results.map((r) => ({
          entryId: r.entry?.id,
          postUrl: r.entry?.postUrl,
          refreshed: r.refreshed,
          updated: r.updated,
          skippedFresh: Boolean(r.skippedFresh),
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

    async deleteWorkEntries(
      clientId,
      reportId,
      entryIds = [],
      { organizationId } = {}
    ) {
      assertValidObjectId(clientId, "clientId");
      assertValidObjectId(reportId, "reportId");

      const [client, report] = await Promise.all([
        ClientModel.findOne(withOrgScope({ _id: clientId }, organizationId))
          .select("_id")
          .lean(),
        ReportModel.findOne(
          withOrgScope({ _id: reportId, clientId }, organizationId)
        )
          .select("_id")
          .lean(),
      ]);
      if (!client || !report) {
        throw httpError("Report not found for this client", 404);
      }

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

    /**
     * Automatically finds Reels with missing/stale/polluted Views across reports,
     * acquires an atomic per-report sync lock so concurrent workers/crons never overlap,
     * refreshes bounded batches, and persists genuine verified Views back to MongoDB.
     */
    async runAutomaticViewsSyncCycle({
      reportId = null,
      clientId = null,
      organizationId = undefined,
      maxReports = 5,
      batchSize = env.viewsSync?.batchSize ?? 20,
      maxBatchesPerReport = env.viewsSync?.maxBatchesPerCycle ?? 3,
      staleAfterHours = env.viewsSync?.staleAfterHours ?? 24,
      attemptCooldownMinutes = env.viewsSync?.attemptCooldownMinutes ?? 60,
      allowApifyFallback = env.viewsSync?.enableApifyFallback ?? true,
      ownerTag = `sync-${process.pid}`,
    } = {}) {
      const nowMs = Date.now();
      const staleCutoff = new Date(
        nowMs - Math.max(1, staleAfterHours) * 3600 * 1000
      );
      const cooldownCutoff = new Date(
        nowMs - Math.max(1, attemptCooldownMinutes) * 60 * 1000
      );

      let targetReports = [];
      if (reportId && clientId) {
        const rep = await ReportModel.findOne(
          withOrgScope({ _id: reportId, clientId }, organizationId ?? undefined)
        )
          .select("_id clientId organizationId title")
          .lean();
        if (rep) targetReports = [rep];
      } else {
        const matchStage = {
          category: "Reel",
          $and: [
            {
              $or: [
                { views: null },
                { views: 2019 },
                { caption: /^popular videos$/i },
                { "metricDetails.views.status": { $ne: "verified" } },
                { fetchedAt: null },
                { fetchedAt: { $lt: staleCutoff } },
              ],
            },
            {
              $or: [
                { "metricDetails.views.attemptedAt": null },
                { "metricDetails.views.attemptedAt": { $exists: false } },
                { "metricDetails.views.attemptedAt": { $lt: cooldownCutoff } },
              ],
            },
          ],
        };

        let reportIds = [];
        if (typeof EntryModel.aggregate === "function") {
          const grouped = await EntryModel.aggregate([
            { $match: matchStage },
            {
              $group: {
                _id: "$reportId",
                clientId: { $first: "$clientId" },
                pendingCount: { $sum: 1 },
              },
            },
            { $sort: { pendingCount: -1 } },
            { $limit: Math.max(1, maxReports) },
          ]);
          reportIds = grouped.map((g) => ({
            _id: g._id,
            clientId: g.clientId,
          }));
        } else {
          const candidates = await EntryModel.find(matchStage)
            .select("reportId clientId")
            .limit(Math.max(1, maxReports * 20))
            .lean();
          const seen = new Set();
          for (const doc of candidates || []) {
            const rid = String(doc.reportId || "");
            if (rid && !seen.has(rid)) {
              seen.add(rid);
              reportIds.push({ _id: doc.reportId, clientId: doc.clientId });
            }
            if (reportIds.length >= maxReports) break;
          }
        }

        if (reportIds.length > 0) {
          targetReports = await ReportModel.find({
            _id: { $in: reportIds.map((r) => r._id) },
            ...(organizationId
              ? withOrgScope({}, organizationId)
              : {}),
          })
            .select("_id clientId organizationId title")
            .lean();
        }
      }

      const cycleSummary = {
        startedAt: new Date(nowMs).toISOString(),
        reportsChecked: targetReports.length,
        reportsSynced: 0,
        reportsLockedSkipped: 0,
        processed: 0,
        updatedCount: 0,
        unavailableCount: 0,
        failedCount: 0,
        skippedFreshCount: 0,
        apifyResolvedCount: 0,
        reportResults: [],
      };

      for (const rep of targetReports) {
        const lock = await acquireReportSyncLock(rep._id, ownerTag);
        if (!lock.acquired) {
          cycleSummary.reportsLockedSkipped += 1;
          cycleSummary.reportResults.push({
            reportId: String(rep._id),
            skipped: true,
            reason: lock.reason,
          });
          continue;
        }

        let afterId = null;
        let batches = 0;
        let repProcessed = 0;
        let repUpdated = 0;
        let repUnavailable = 0;
        let repFailed = 0;
        let repSkippedFresh = 0;
        let repApify = 0;
        try {
          while (batches < Math.max(1, maxBatchesPerReport)) {
            const batchRes = await this.refreshEligibleReportMetrics(
              String(rep.clientId),
              String(rep._id),
              {
                category: "Reel",
                mode: "missing_or_stale",
                limit: batchSize,
                afterId,
                reuseFresh: true,
                allowApifyFallback,
                staleAfterHours,
                attemptCooldownMinutes,
                respectCooldown: true,
                organizationId: rep.organizationId || organizationId || undefined,
              }
            );
            batches += 1;
            repProcessed += batchRes.processed || 0;
            repUpdated += batchRes.updatedCount || 0;
            repUnavailable += batchRes.unavailableCount || 0;
            repFailed += batchRes.failedCount || 0;
            repSkippedFresh += batchRes.skippedFreshCount || 0;
            repApify += batchRes.apifyResolvedCount || 0;

            if (!batchRes.hasMore || !batchRes.nextAfterId || !batchRes.processed) {
              break;
            }
            afterId = batchRes.nextAfterId;
          }

          cycleSummary.reportsSynced += 1;
          cycleSummary.processed += repProcessed;
          cycleSummary.updatedCount += repUpdated;
          cycleSummary.unavailableCount += repUnavailable;
          cycleSummary.failedCount += repFailed;
          cycleSummary.skippedFreshCount += repSkippedFresh;
          cycleSummary.apifyResolvedCount += repApify;
          cycleSummary.reportResults.push({
            reportId: String(rep._id),
            title: rep.title || "",
            batches,
            processed: repProcessed,
            updatedCount: repUpdated,
            unavailableCount: repUnavailable,
            failedCount: repFailed,
            apifyResolvedCount: repApify,
          });
        } finally {
          await releaseReportSyncLock(rep._id, ownerTag);
        }
      }

      cycleSummary.finishedAt = new Date().toISOString();
      return cycleSummary;
    },

    async getViewsSyncDiagnostics({ attemptMetaRefresh = false } = {}) {
      const credentials =
        typeof metaFetcher.inspectCredentials === "function"
          ? await metaFetcher.inspectCredentials({
              attemptRefresh: attemptMetaRefresh,
            })
          : null;
      return {
        credentials,
        inFlightEntries: inFlightEntryPromises.size,
        inFlightReports: inFlightReportSyncs.size,
        recentRefreshLogs: recentRefreshLogs.slice(-50).reverse(),
      };
    },
  };
}

export const reportService = createReportService();
