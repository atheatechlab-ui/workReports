import axios from "axios";
import { auth } from "../config/firebase";
import { calculateReportStats } from "../utils/formatters";
import { INITIAL_CLIENTS, INITIAL_REPORTS } from "../data/mockData";

const STORAGE_KEY = "work_reports_crm_store_v2";
const MOCK_JOBS_KEY = "work_reports_mock_jobs_v1";

let unauthorizedHandler = null;

export function registerUnauthorizedHandler(handler) {
  unauthorizedHandler = typeof handler === "function" ? handler : null;
  return () => {
    if (unauthorizedHandler === handler) unauthorizedHandler = null;
  };
}

/**
 * Centralized Axios client configured from VITE_API_URL.
 * Falls back to "/api" so Vite's dev proxy routes requests to http://127.0.0.1:5002.
 */
export const apiClient = axios.create({
  baseURL: (import.meta.env.VITE_API_URL || "/api").replace(/\/+$/, ""),
  headers: {
    "Content-Type": "application/json",
  },
  timeout: 20000,
});

apiClient.interceptors.request.use(async (config) => {
  const isPublicClientReport = String(config?.url || "").startsWith(
    "/client-reports/"
  );
  if (!isPublicClientReport && auth?.currentUser) {
    try {
      const token = await auth.currentUser.getIdToken();
      if (token) {
        config.headers = config.headers || {};
        config.headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Allow request to proceed; backend will enforce 401 if token unavailable
    }
  }
  return config;
});

apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const status = error?.response?.status || null;
    const config = error?.config;
    const isPublicClientReport = String(config?.url || "").startsWith(
      "/client-reports/"
    );

    // Automatically refresh an expired Firebase ID token once and retry
    if (
      status === 401 &&
      config &&
      !config._retriedAuth &&
      !isPublicClientReport &&
      auth?.currentUser
    ) {
      try {
        const freshToken = await auth.currentUser.getIdToken(true);
        if (freshToken) {
          config._retriedAuth = true;
          config.headers = config.headers || {};
          config.headers.Authorization = `Bearer ${freshToken}`;
          return await apiClient(config);
        }
      } catch {
        // Token refresh failed; fall through to unauthorized handler
      }
    }

    if (status === 401 && !isPublicClientReport && unauthorizedHandler) {
      unauthorizedHandler(error);
    }

    let message =
      error?.response?.data?.error ||
      error?.response?.data?.message ||
      error?.message ||
      "An unexpected network error occurred.";
    if (status === 502 || status === 504) {
      message =
        "Backend API server is unreachable on port 5002. Start backend/server.js (npm run dev in backend/).";
    }
    const wrapped = new Error(message);
    wrapped.status = status;
    wrapped.code = error?.response?.data?.code || null;
    return Promise.reject(wrapped);
  }
);

export const authApi = {
  async getMe() {
    const { data } = await apiClient.get("/auth/me");
    return data.user;
  },
  async syncProfile(name) {
    const { data } = await apiClient.post("/auth/sync-profile", { name });
    return data.user;
  },
};

export const IS_MOCK_MODE = import.meta.env.VITE_USE_MOCK === "true";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function readStore() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.clients) && Array.isArray(parsed?.reports)) {
        return parsed;
      }
    }
  } catch {
    // Fall back to seeded mock data if storage is unavailable.
  }
  const seeded = {
    clients: clone(INITIAL_CLIENTS),
    reports: clone(INITIAL_REPORTS),
  };
  writeStore(seeded);
  return seeded;
}

function writeStore(store) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota errors.
  }
}

function readMockJobs() {
  try {
    const raw = window.localStorage.getItem(MOCK_JOBS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // Ignore
  }
  return {};
}

function writeMockJobs(jobsMap) {
  try {
    window.localStorage.setItem(MOCK_JOBS_KEY, JSON.stringify(jobsMap));
  } catch {
    // Ignore
  }
}

function generateId(prefix) {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function generateMockToken(clientSlug = "client") {
  const cleanSlug =
    String(clientSlug)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .slice(0, 8) || "client";
  const rand = Math.random().toString(36).slice(2, 8);
  return `wr_tok_${cleanSlug}_${rand}`;
}

export function getClientPreviewPath(token) {
  return `/client-reports/${encodeURIComponent(token)}`;
}

export function getClientPreviewUrl(token) {
  const path = getClientPreviewPath(token);
  if (typeof window === "undefined") return path;
  return `${window.location.origin}${path}`;
}

function hashSeed(input) {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  return hash;
}

export function buildMockWorkEntryFromUrl(url, defaults = {}) {
  const trimmed = String(url || "").trim();
  const seed = hashSeed(trimmed || String(Date.now()));
  const lower = trimmed.toLowerCase();

  let detectedPlatform = "Instagram";
  let pageHandle = defaults.page || "@clientbrand";
  if (lower.includes("facebook.com") || lower.includes("fb.com")) {
    detectedPlatform = "Facebook";
    pageHandle = defaults.page || "Client Facebook";
  }

  const inferredCategory =
    defaults.category ||
    (lower.includes("/reel") || lower.includes("/watch") || lower.includes("/videos")
      ? "Reel"
      : "Static Post");

  const slugSegment = trimmed
    .replace(/^https?:\/\//i, "")
    .split("/")
    .filter(Boolean)
    .pop();

  const shortCode = (slugSegment || `post${seed % 9999}`)
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 12);

  const pagePostId =
    detectedPlatform === "Facebook"
      ? `FB-${180400000000 + (seed % 99999999)}`
      : shortCode || String(180400000000 + (seed % 99999999));

  const isReel = inferredCategory === "Reel";
  const views = isReel ? 12000 + (seed % 42000) : null;
  const likes = 350 + (seed % 3200);
  const shares = detectedPlatform === "Facebook" ? Math.round(likes * 0.16) : null;
  const comments = Math.round(likes * 0.05);

  const teamPool = [
    "Arjun Mehta",
    "Claire Evans",
    "Sophia Patel",
    "Maya Lin",
    "Daniel Kim",
  ];

  return {
    id: generateId("ent"),
    date: defaults.date || new Date().toISOString().slice(0, 10),
    deliverable:
      defaults.deliverable ||
      `${detectedPlatform} ${inferredCategory} (${shortCode || "Campaign"})`,
    caption:
      defaults.caption ||
      `${detectedPlatform} ${inferredCategory} deliverable imported from ${pageHandle}`,
    thumbnail: defaults.thumbnail || "",
    postUrl: trimmed,
    url: trimmed,
    platform: detectedPlatform,
    category: inferredCategory,
    member: defaults.member || teamPool[seed % teamPool.length],
    pagePostId,
    page: pageHandle,
    views,
    likes,
    shares,
    comments,
    metricDetails: {
      views: {
        status: isReel ? "verified" : "not_applicable",
        reason: isReel
          ? ""
          : `Views are not provided by the platform for static ${detectedPlatform} posts.`,
      },
      likes: { status: "verified", reason: "" },
      shares: {
        status: shares !== null ? "verified" : "unavailable",
        reason:
          shares !== null ? "" : "Instagram does not expose share counts.",
      },
      comments: { status: "verified", reason: "" },
    },
    dataSource: "Mock Mode",
    status: defaults.status || "Published",
  };
}

function enrichClient(client, reports) {
  const clientReports = reports.filter((r) => r.clientId === client.id);
  const publishedCount = clientReports.filter(
    (r) => r.status === "Published"
  ).length;
  const totalDeliverables = clientReports.reduce(
    (sum, report) => sum + (report.entries?.length || 0),
    0
  );
  const totalViews = clientReports.reduce(
    (sum, report) =>
      sum +
      (report.entries || []).reduce((entrySum, rawEntry) => {
        const entry = normalizeEntry(rawEntry);
        return entrySum + (typeof entry.views === "number" ? entry.views : 0);
      }, 0),
    0
  );
  return {
    ...client,
    reportCount: clientReports.length,
    publishedCount,
    totalDeliverables,
    totalViews,
  };
}

function coerceMetricValue(val) {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return Math.trunc(val);
  }
  return null;
}

function normalizeEntry(entry) {
  const hasServerOrig =
    entry?.originalMetrics && typeof entry.originalMetrics === "object";
  const overrides = entry?.metricOverrides || {};
  const originalMetrics = {
    views: coerceMetricValue(
      hasServerOrig ? entry.originalMetrics.views : entry?.views
    ),
    likes: coerceMetricValue(
      hasServerOrig ? entry.originalMetrics.likes : entry?.likes
    ),
    shares: coerceMetricValue(
      hasServerOrig ? entry.originalMetrics.shares : entry?.shares
    ),
    comments: coerceMetricValue(
      hasServerOrig ? entry.originalMetrics.comments : entry?.comments
    ),
  };
  const metricOverrides = {
    views: coerceMetricValue(overrides.views),
    likes: coerceMetricValue(overrides.likes),
    shares: coerceMetricValue(overrides.shares),
    comments: coerceMetricValue(overrides.comments),
    updatedAt: overrides.updatedAt || null,
    updatedBy: overrides.updatedBy || null,
  };
  const resolveField = (field) => {
    if (hasServerOrig) return coerceMetricValue(entry[field]);
    return metricOverrides[field] !== null
      ? metricOverrides[field]
      : originalMetrics[field];
  };

  return {
    ...entry,
    id: entry.id || String(entry._id || ""),
    url: entry.postUrl || entry.url || "",
    postUrl: entry.postUrl || entry.url || "",
    views: resolveField("views"),
    likes: resolveField("likes"),
    shares: resolveField("shares"),
    comments: resolveField("comments"),
    originalMetrics,
    metricOverrides,
  };
}

function applyReportTotalOverrides(baseStats, overrides = {}) {
  const pick = (field) => {
    const val = overrides?.[field];
    return typeof val === "number" && Number.isFinite(val)
      ? Math.trunc(val)
      : baseStats?.[field] ?? null;
  };
  return {
    ...baseStats,
    totalViews: pick("totalViews"),
    totalLikes: pick("totalLikes"),
    totalComments: pick("totalComments"),
    totalShares: pick("totalShares"),
  };
}

function normalizeReport(report) {
  if (!report) return null;
  const normalizedEntries = Array.isArray(report.entries)
    ? report.entries.map(normalizeEntry)
    : undefined;
  const overrides = report.metricOverrides || null;
  const calculatedStats =
    report.calculatedStats ||
    (normalizedEntries ? calculateReportStats(normalizedEntries) : report.stats);
  const stats = report.stats
    ? report.stats
    : calculatedStats
      ? applyReportTotalOverrides(calculatedStats, overrides)
      : undefined;

  return {
    ...report,
    id: report.id || String(report._id || ""),
    clientId: String(report.clientId || ""),
    periodStart: report.periodStart
      ? String(report.periodStart).slice(0, 10)
      : "",
    periodEnd: report.periodEnd ? String(report.periodEnd).slice(0, 10) : "",
    entries: normalizedEntries,
    calculatedStats,
    stats,
    metricOverrides: overrides,
  };
}

export const clientsApi = {
  async list() {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.get("/clients");
      return data.clients || [];
    }
    const store = readStore();
    return store.clients.map((client) => enrichClient(client, store.reports));
  },

  async getById(clientId) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.get(`/clients/${clientId}`);
      return data.client;
    }
    const store = readStore();
    const client = store.clients.find((c) => c.id === clientId);
    if (!client) {
      throw new Error("Client not found");
    }
    return enrichClient(client, store.reports);
  },

  async create(payload) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.post("/clients", payload);
      return data.client;
    }
    const store = readStore();
    const accents = ["indigo", "emerald", "sky", "amber", "violet", "rose"];
    const newClient = {
      id: generateId("cli"),
      name: payload.name.trim(),
      industry: payload.industry?.trim() || "Digital Marketing",
      contactName: payload.contactName?.trim() || "Primary Contact",
      contactEmail: payload.contactEmail?.trim() || "contact@example.com",
      accountManager: payload.accountManager?.trim() || "Marcus Reid",
      defaultProject:
        payload.defaultProject?.trim() || "Monthly Content Retainer",
      status: payload.status || "Active",
      billingType: payload.billingType || "Monthly Retainer",
      accentColor: accents[store.clients.length % accents.length],
      createdAt: new Date().toISOString().slice(0, 10),
    };
    store.clients.unshift(newClient);
    writeStore(store);
    return enrichClient(newClient, store.reports);
  },
};

export const reportsApi = {
  async listByClient(clientId) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.get(`/clients/${clientId}/reports`);
      return (data.reports || []).map(normalizeReport);
    }
    const store = readStore();
    return store.reports
      .filter((r) => r.clientId === clientId)
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
      .map(normalizeReport);
  },

  async getById(clientId, reportId) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.get(
        `/clients/${clientId}/reports/${reportId}`
      );
      return normalizeReport(data.report);
    }
    const store = readStore();
    const report = store.reports.find(
      (r) => r.id === reportId && r.clientId === clientId
    );
    if (!report) {
      throw new Error("Work report not found");
    }
    return normalizeReport(clone(report));
  },

  async getEntries(clientId, reportId, params = {}) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.get(
        `/clients/${clientId}/reports/${reportId}/entries`,
        { params }
      );
      return {
        entries: (data.entries || []).map(normalizeEntry),
        pagination: data.pagination,
        counts: data.counts,
      };
    }
    const report = await this.getById(clientId, reportId);
    const allEntries = (report.entries || []).sort((a, b) =>
      a.date < b.date ? 1 : a.date > b.date ? -1 : 0
    );
    const category = params.category || "All";
    const q = String(params.search || "").trim().toLowerCase();

    const filtered = allEntries.filter((entry) => {
      if (category !== "All" && entry.category !== category) return false;
      if (!q) return true;
      return [
        entry.deliverable,
        entry.member,
        entry.page,
        entry.pagePostId,
        entry.category,
        entry.status,
        entry.postUrl,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q);
    });

    const page = Math.max(1, Number.parseInt(params.page, 10) || 1);
    const limit = Math.max(1, Number.parseInt(params.limit, 10) || 10);
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * limit;

    return {
      entries: filtered.slice(start, start + limit),
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
      },
      counts: {
        all: allEntries.length,
        reel: allEntries.filter((e) => e.category === "Reel").length,
        staticPost: allEntries.filter((e) => e.category === "Static Post").length,
      },
    };
  },

  async exportEntriesCsv(clientId, reportId, params = {}) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.get(
        `/clients/${clientId}/reports/${reportId}/entries/export`,
        { params, responseType: "blob" }
      );
      return data;
    }
    return null;
  },

  async create(clientId, payload) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.post(
        `/clients/${clientId}/reports`,
        payload
      );
      return normalizeReport(data.report);
    }
    const store = readStore();
    const client = store.clients.find((c) => c.id === clientId);
    if (!client) {
      throw new Error("Client not found");
    }
    const now = new Date().toISOString();
    const status = payload.status === "Published" ? "Published" : "Draft";
    const newReport = {
      id: generateId("rep"),
      clientId,
      title: payload.title.trim(),
      projectName:
        payload.projectName?.trim() ||
        client.defaultProject ||
        "Content Delivery",
      owner: payload.owner?.trim() || client.accountManager || "Marcus Reid",
      periodStart: payload.periodStart,
      periodEnd: payload.periodEnd,
      status,
      publicToken: generateMockToken(client.name),
      summary: payload.summary?.trim() || "",
      updatedAt: now,
      publishedAt: status === "Published" ? now : null,
      entries: (payload.entries || []).map(normalizeEntry),
    };
    store.reports.unshift(newReport);
    writeStore(store);
    return normalizeReport(clone(newReport));
  },

  async update(clientId, reportId, updates) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.patch(
        `/clients/${clientId}/reports/${reportId}`,
        updates
      );
      return normalizeReport(data.report);
    }
    const store = readStore();
    const index = store.reports.findIndex(
      (r) => r.id === reportId && r.clientId === clientId
    );
    if (index === -1) {
      throw new Error("Work report not found");
    }
    const current = store.reports[index];
    const nextStatus = updates.status ?? current.status;
    const now = new Date().toISOString();
    const updated = {
      ...current,
      ...updates,
      status: nextStatus,
      updatedAt: now,
      publishedAt:
        nextStatus === "Published" ? current.publishedAt || now : null,
    };
    store.reports[index] = updated;
    writeStore(store);
    return normalizeReport(clone(updated));
  },

  async rename(clientId, reportId, title) {
    return this.update(clientId, reportId, { title: title.trim() });
  },

  async togglePublish(clientId, reportId) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.post(
        `/clients/${clientId}/reports/${reportId}/toggle-publish`
      );
      return normalizeReport(data.report);
    }
    const store = readStore();
    const current = store.reports.find(
      (r) => r.id === reportId && r.clientId === clientId
    );
    if (!current) {
      throw new Error("Work report not found");
    }
    const nextStatus = current.status === "Published" ? "Draft" : "Published";
    return this.update(clientId, reportId, { status: nextStatus });
  },

  async regenerateToken(clientId, reportId) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.post(
        `/clients/${clientId}/reports/${reportId}/new-link`
      );
      return normalizeReport(data.report);
    }
    const store = readStore();
    const client = store.clients.find((c) => c.id === clientId);
    const nextToken = generateMockToken(client?.name || "report");
    return this.update(clientId, reportId, { publicToken: nextToken });
  },

  async deleteEntries(clientId, reportId, entryIds = []) {
    if (!IS_MOCK_MODE) {
      await apiClient.post(
        `/clients/${clientId}/reports/${reportId}/entries/bulk-delete`,
        { entryIds }
      );
      return this.getById(clientId, reportId);
    }
    const report = await this.getById(clientId, reportId);
    const idSet = new Set(entryIds);
    const nextEntries = (report.entries || []).filter(
      (entry) => !idSet.has(entry.id)
    );
    return this.update(clientId, reportId, { entries: nextEntries });
  },

  async updateEntryMetrics(clientId, reportId, entryId, metricsPayload = {}) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.patch(
        `/clients/${clientId}/reports/${reportId}/entries/${entryId}/metrics`,
        metricsPayload
      );
      return normalizeEntry(data.entry);
    }

    const store = readStore();
    const repIndex = store.reports.findIndex(
      (r) => r.id === reportId && r.clientId === clientId
    );
    if (repIndex === -1) {
      throw new Error("Work report not found");
    }
    const report = store.reports[repIndex];
    const entries = Array.isArray(report.entries) ? [...report.entries] : [];
    const entryIndex = entries.findIndex((e) => e.id === entryId);
    if (entryIndex === -1) {
      throw new Error("Work entry not found");
    }

    const existing = entries[entryIndex];
    const currentOverrides = existing.metricOverrides || {};
    const nextOverrides = {
      views: coerceMetricValue(currentOverrides.views),
      likes: coerceMetricValue(currentOverrides.likes),
      shares: coerceMetricValue(currentOverrides.shares),
      comments: coerceMetricValue(currentOverrides.comments),
      updatedAt: new Date().toISOString(),
      updatedBy: "super_admin",
    };

    for (const field of ["views", "likes", "shares", "comments"]) {
      if (
        Object.prototype.hasOwnProperty.call(metricsPayload, field) &&
        metricsPayload[field] !== undefined
      ) {
        const val = metricsPayload[field];
        nextOverrides[field] =
          val === null || val === "" ? null : Math.trunc(Number(val));
      }
    }

    const anyOverride = ["views", "likes", "shares", "comments"].some(
      (field) => nextOverrides[field] !== null
    );
    if (!anyOverride) {
      nextOverrides.updatedAt = null;
      nextOverrides.updatedBy = null;
    }

    entries[entryIndex] = {
      ...existing,
      metricOverrides: nextOverrides,
    };
    store.reports[repIndex] = {
      ...report,
      entries,
      updatedAt: new Date().toISOString(),
    };
    writeStore(store);
    return normalizeEntry(entries[entryIndex]);
  },

  async updateTotals(clientId, reportId, totalsPayload = {}) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.patch(
        `/clients/${clientId}/reports/${reportId}/totals`,
        totalsPayload
      );
      return normalizeReport(data.report);
    }

    const store = readStore();
    const repIndex = store.reports.findIndex(
      (r) => r.id === reportId && r.clientId === clientId
    );
    if (repIndex === -1) {
      throw new Error("Work report not found");
    }

    const report = store.reports[repIndex];
    const currentOverrides = report.metricOverrides || {};
    const nextOverrides = {
      totalViews: coerceMetricValue(currentOverrides.totalViews),
      totalLikes: coerceMetricValue(currentOverrides.totalLikes),
      totalComments: coerceMetricValue(currentOverrides.totalComments),
      totalShares: coerceMetricValue(currentOverrides.totalShares),
      updatedAt: new Date().toISOString(),
      updatedBy: "super_admin",
    };

    for (const field of [
      "totalViews",
      "totalLikes",
      "totalComments",
      "totalShares",
    ]) {
      if (
        Object.prototype.hasOwnProperty.call(totalsPayload, field) &&
        totalsPayload[field] !== undefined
      ) {
        const val = totalsPayload[field];
        nextOverrides[field] =
          val === null || val === "" ? null : Math.trunc(Number(val));
      }
    }

    const anyOverride = [
      "totalViews",
      "totalLikes",
      "totalComments",
      "totalShares",
    ].some((field) => nextOverrides[field] !== null);
    if (!anyOverride) {
      nextOverrides.updatedAt = null;
      nextOverrides.updatedBy = null;
    }

    const updated = {
      ...report,
      metricOverrides: nextOverrides,
      updatedAt: new Date().toISOString(),
    };
    store.reports[repIndex] = updated;
    writeStore(store);
    return normalizeReport(clone(updated));
  },

  async refreshEntryMetrics(clientId, reportId, entryId) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.post(
        `/clients/${clientId}/reports/${reportId}/entries/${entryId}/refresh`,
        {}
      );
      return {
        ...data,
        entry: data.entry ? normalizeEntry(data.entry) : null,
        report: data.report ? normalizeReport(data.report) : null,
      };
    }

    const store = readStore();
    const entry = store.entries.find(
      (e) => e.id === entryId && e.reportId === reportId && e.clientId === clientId
    );
    if (!entry) throw new Error("Work entry not found");
    const now = new Date().toISOString();
    entry.fetchedAt = now;
    entry.lastUpdatedAt = now;
    entry.dataSource = entry.dataSource || "Frontend Mock Mode";
    writeStore(store);
    const report = store.reports.find((r) => r.id === reportId && r.clientId === clientId);
    return {
      success: true,
      refreshed: true,
      updated: true,
      entry: normalizeEntry(clone(entry)),
      report: report ? normalizeReport(clone(report)) : null,
    };
  },

  async refreshEligibleMetrics(clientId, reportId, payload = {}) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.post(
        `/clients/${clientId}/reports/${reportId}/entries/refresh`,
        payload
      );
      return {
        ...data,
        entries: Array.isArray(data.entries)
          ? data.entries.map(normalizeEntry)
          : [],
        report: data.report ? normalizeReport(data.report) : null,
      };
    }

    const store = readStore();
    const now = new Date().toISOString();
    const matching = store.entries
      .filter((e) => e.reportId === reportId && e.clientId === clientId)
      .slice(0, payload.limit || 20);
    for (const entry of matching) {
      entry.fetchedAt = now;
      entry.lastUpdatedAt = now;
    }
    writeStore(store);
    const report = store.reports.find((r) => r.id === reportId && r.clientId === clientId);
    return {
      success: true,
      processed: matching.length,
      updatedCount: matching.length,
      unavailableCount: 0,
      failedCount: 0,
      totalEligible: matching.length,
      remainingEligible: 0,
      hasMore: false,
      nextAfterId: null,
      entries: matching.map((e) => normalizeEntry(clone(e))),
      report: report ? normalizeReport(clone(report)) : null,
    };
  },
};

export const importsApi = {
  async submitJson(clientId, reportId, payload) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.post(
        `/clients/${clientId}/reports/${reportId}/imports`,
        payload
      );
      return data.job;
    }

    // Mock async job simulation when VITE_USE_MOCK=true
    const urls = payload.url
      ? [payload.url]
      : Array.isArray(payload.urls)
        ? payload.urls
        : String(payload.urlsText || "")
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);

    const store = readStore();
    const repIdx = store.reports.findIndex(
      (r) => r.id === reportId && r.clientId === clientId
    );
    if (repIdx === -1) throw new Error("Report not found");

    const existingUrls = new Set(
      (store.reports[repIdx].entries || []).map((e) => (e.postUrl || e.url || "").trim())
    );

    const created = [];
    let duplicate = 0;
    const failures = [];

    for (const rawUrl of urls) {
      if (!/^https?:\/\/(www\.)?(instagram\.com|facebook\.com|fb\.watch)/i.test(rawUrl)) {
        failures.push({
          id: generateId("fail"),
          originalUrl: rawUrl,
          errorCode: "UNSUPPORTED_PLATFORM",
          errorMessage: "Only Instagram and Facebook URLs are supported.",
          retryable: false,
        });
        continue;
      }
      if (existingUrls.has(rawUrl)) {
        duplicate += 1;
        continue;
      }
      existingUrls.add(rawUrl);
      created.push(
        buildMockWorkEntryFromUrl(rawUrl, {
          date: payload.defaultDate,
          category: payload.defaultCategory,
          status: payload.defaultStatus,
        })
      );
    }

    store.reports[repIdx].entries = [
      ...created,
      ...(store.reports[repIdx].entries || []),
    ];
    store.reports[repIdx].updatedAt = new Date().toISOString();
    writeStore(store);

    const jobId = generateId("job");
    const job = {
      id: jobId,
      clientId,
      reportId,
      sourceType: payload.url ? "one_link" : "bulk_paste",
      status: failures.length > 0 ? "completed_with_errors" : "completed",
      total: urls.length,
      processed: urls.length,
      successful: created.length,
      failed: failures.length,
      duplicate,
      pending: 0,
      cancelled: 0,
      progressPercent: 100,
      failures,
      createdAt: new Date().toISOString(),
    };
    const jobsMap = readMockJobs();
    jobsMap[jobId] = job;
    writeMockJobs(jobsMap);
    return job;
  },

  async submitFile(clientId, reportId, formData) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.post(
        `/clients/${clientId}/reports/${reportId}/imports`,
        formData,
        {
          headers: { "Content-Type": "multipart/form-data" },
          timeout: 60000,
        }
      );
      return data.job;
    }

    const file = formData.get("file");
    return this.submitJson(clientId, reportId, {
      urls: [
        `https://www.instagram.com/reel/mock_file_${Date.now().toString(36)}/`,
      ],
      defaultDate: formData.get("defaultDate"),
      defaultCategory: formData.get("defaultCategory"),
      defaultStatus: formData.get("defaultStatus"),
      fileName: file?.name || "import.csv",
    });
  },

  async listJobs(clientId, reportId) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.get(
        `/clients/${clientId}/reports/${reportId}/imports`
      );
      return data.jobs || [];
    }
    const jobsMap = readMockJobs();
    return Object.values(jobsMap).filter(
      (j) => j.clientId === clientId && j.reportId === reportId
    );
  },

  async getJob(clientId, reportId, jobId) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.get(
        `/clients/${clientId}/reports/${reportId}/imports/${jobId}`
      );
      return data.job;
    }
    const jobsMap = readMockJobs();
    return jobsMap[jobId];
  },

  async getFailures(clientId, reportId, jobId, params = {}) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.get(
        `/clients/${clientId}/reports/${reportId}/imports/${jobId}/failures`,
        { params }
      );
      return data;
    }
    const jobsMap = readMockJobs();
    const job = jobsMap[jobId];
    return {
      items: job?.failures || [],
      retryableCount: 0,
      pagination: { page: 1, limit: 50, total: job?.failures?.length || 0, totalPages: 1 },
    };
  },

  async retryFailures(clientId, reportId, jobId, includeNonRetryable = false) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.post(
        `/clients/${clientId}/reports/${reportId}/imports/${jobId}/retry`,
        { includeNonRetryable }
      );
      return data;
    }
    const jobsMap = readMockJobs();
    return { retriedCount: 0, job: jobsMap[jobId] };
  },

  async cancelJob(clientId, reportId, jobId) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.post(
        `/clients/${clientId}/reports/${reportId}/imports/${jobId}/cancel`
      );
      return data.job;
    }
    const jobsMap = readMockJobs();
    return jobsMap[jobId];
  },
};

export const publicReportsApi = {
  async getByToken(token, params = {}) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.get(`/client-reports/${token}`, {
        params,
      });
      return {
        report: normalizeReport(data.report),
        client: data.client,
        entries: (data.entries || []).map(normalizeEntry),
        pagination: data.pagination,
        counts: data.counts,
        stats: data.stats || null,
      };
    }

    const store = readStore();
    const report = store.reports.find((r) => r.publicToken === token);
    if (!report) {
      throw new Error("Client report link is invalid or does not exist.");
    }
    if (report.status !== "Published" && params.preview !== "true") {
      throw new Error(
        "This report is currently in Draft status and has not been published for client access."
      );
    }
    const client = store.clients.find((c) => c.id === report.clientId) || null;
    const normalized = normalizeReport(clone(report));
    const allEntries = (normalized.entries || []).sort((a, b) =>
      a.date < b.date ? 1 : a.date > b.date ? -1 : 0
    );
    const category = params.category || "All";
    const dateFrom = params.dateFrom || "";
    const dateTo = params.dateTo || "";
    const filtered = allEntries.filter((entry) => {
      if (category !== "All" && entry.category !== category) return false;
      if (dateFrom && entry.date < dateFrom) return false;
      if (dateTo && entry.date > dateTo) return false;
      return true;
    });

    const page = Math.max(1, Number.parseInt(params.page, 10) || 1);
    const limit = Math.max(1, Number.parseInt(params.limit, 10) || 12);
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * limit;

    return {
      report: normalized,
      client: client ? clone(client) : null,
      entries: filtered.slice(start, start + limit),
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
        hasMore: safePage < totalPages,
      },
      counts: {
        all: allEntries.length,
        reel: allEntries.filter((e) => e.category === "Reel").length,
        staticPost: allEntries.filter((e) => e.category === "Static Post").length,
      },
      stats:
        category === "All" && !dateFrom && !dateTo
          ? applyReportTotalOverrides(
              calculateReportStats(filtered),
              normalized.metricOverrides
            )
          : calculateReportStats(filtered),
    };
  },

  async exportCsv(token, params = {}) {
    if (!IS_MOCK_MODE) {
      const { data } = await apiClient.get(`/client-reports/${token}/export`, {
        params,
        responseType: "blob",
      });
      return data;
    }
    return null;
  },
};
