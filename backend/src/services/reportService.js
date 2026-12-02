import crypto from "crypto";
import mongoose from "mongoose";
import { Client } from "../models/Client.js";
import { Report } from "../models/Report.js";
import { ClientPreviewToken } from "../models/ClientPreviewToken.js";
import { WorkEntry } from "../models/WorkEntry.js";
import { serializeWorkEntriesToCsv } from "../utils/csvExport.js";

function httpError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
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
        totalViews: { $sum: { $ifNull: ["$views", 0] } },
        viewsAvailableCount: {
          $sum: { $cond: [{ $ne: ["$views", null] }, 1, 0] },
        },
        totalLikes: { $sum: { $ifNull: ["$likes", 0] } },
        likesAvailableCount: {
          $sum: { $cond: [{ $ne: ["$likes", null] }, 1, 0] },
        },
        totalShares: { $sum: { $ifNull: ["$shares", 0] } },
        sharesAvailableCount: {
          $sum: { $cond: [{ $ne: ["$shares", null] }, 1, 0] },
        },
        totalComments: { $sum: { $ifNull: ["$comments", 0] } },
        commentsAvailableCount: {
          $sum: { $cond: [{ $ne: ["$comments", null] }, 1, 0] },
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
              totalViews: { $sum: { $ifNull: ["$views", 0] } },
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
              totalViews: { $sum: { $ifNull: ["$views", 0] } },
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
                  totalViews: { $sum: { $ifNull: ["$views", 0] } },
                  viewsAvailableCount: {
                    $sum: { $cond: [{ $ne: ["$views", null] }, 1, 0] },
                  },
                  totalLikes: { $sum: { $ifNull: ["$likes", 0] } },
                  likesAvailableCount: {
                    $sum: { $cond: [{ $ne: ["$likes", null] }, 1, 0] },
                  },
                },
              },
            ])
          : [];

      const statsMap = new Map(statsAgg.map((s) => [String(s._id), s]));

      return reports.map((report) => {
        const st = statsMap.get(String(report._id));
        return {
          ...report,
          id: String(report._id),
          stats: {
            totalEntries: st?.totalEntries || 0,
            reelsCount: st?.reelsCount || 0,
            staticCount: st?.staticCount || 0,
            totalViews: st?.viewsAvailableCount > 0 ? st.totalViews : null,
            totalLikes: st?.likesAvailableCount > 0 ? st.totalLikes : null,
          },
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

      const stats = await aggregateEntryStats(EntryModel, {
        clientId: report.clientId,
        reportId: report._id,
      });

      return {
        ...report,
        id: String(report._id),
        stats,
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
        entries: entries.map((e) => ({ ...e, id: String(e._id) })),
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

      const [client, entriesResult, stats] = await Promise.all([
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
        lastUpdatedAt: entry.lastUpdatedAt || entry.updatedAt || null,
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
