import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import mongoose from "mongoose";
import XLSX from "xlsx";

import { env } from "../src/config/env.js";
import { createApp } from "../src/app.js";
import { createReportService } from "../src/services/reportService.js";
import { createImportService } from "../src/services/importService.js";
import { processImportJob } from "../src/workers/importProcessor.js";
import {
  resumeInterruptedImportJobs,
  startImportWorker,
  stopImportWorker,
} from "../src/workers/importWorker.js";
import {
  classifyAxiosOrMetaError,
  MetaApiService,
} from "../src/services/metaApiService.js";
import {
  ApifyTokenManager,
  sanitizeApifyText,
} from "../src/services/apifyTokenManager.js";
import { parseSpreadsheetBuffer } from "../src/utils/fileParser.js";
import {
  extractInstagramShareCode,
  extractInstagramShortcode,
  isInstagramShareUrl,
  normalizeSocialUrl,
} from "../src/utils/urlNormalizer.js";

/**
 * Lightweight in-memory Mongoose-compatible collection wrapper so tests
 * exercise the real Express routes, controllers, services, parsers, and batch worker
 * without requiring external MongoDB or Redis daemons.
 */
function createMemoryModel(name, uniqueKeys = []) {
  const docs = [];
  const byId = new Map();

  function cloneVal(v) {
    if (v === null || v === undefined) return v;
    if (v instanceof Date) return new Date(v.getTime());
    if (v instanceof mongoose.Types.ObjectId) return v;
    if (Array.isArray(v)) return v.map(cloneVal);
    if (typeof v === "object") {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        out[k] = cloneVal(val);
      }
      return out;
    }
    return v;
  }

  function matchCondition(docVal, cond) {
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId) && !(cond instanceof RegExp)) {
      if ("$in" in cond) {
        return cond.$in.some((item) => String(item) === String(docVal));
      }
      if ("$ne" in cond) {
        return docVal !== cond.$ne && String(docVal) !== String(cond.$ne);
      }
      if ("$gte" in cond || "$lte" in cond || "$gt" in cond) {
        if ("$gte" in cond && !(docVal >= cond.$gte)) return false;
        if ("$lte" in cond && !(docVal <= cond.$lte)) return false;
        if ("$gt" in cond) {
          const lhs = docVal instanceof mongoose.Types.ObjectId ? String(docVal) : docVal;
          const rhs = cond.$gt instanceof mongoose.Types.ObjectId ? String(cond.$gt) : cond.$gt;
          if (!(lhs > rhs)) return false;
        }
        return true;
      }
    }
    if (cond instanceof RegExp) {
      return cond.test(String(docVal ?? ""));
    }
    if (cond instanceof mongoose.Types.ObjectId || docVal instanceof mongoose.Types.ObjectId) {
      return String(docVal) === String(cond);
    }
    return docVal === cond;
  }

  function matchesFilter(doc, filter = {}) {
    for (const [key, val] of Object.entries(filter)) {
      if (key === "$or") {
        if (!val.some((sub) => matchesFilter(doc, sub))) return false;
      } else if (!matchCondition(doc[key], val)) {
        return false;
      }
    }
    return true;
  }

  function applyUpdate(doc, update) {
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        doc[k] = cloneVal(v);
      }
    }
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        doc[k] = Number(doc[k] || 0) + v;
      }
    }
    doc.updatedAt = new Date();
  }

  function wrapDoc(raw) {
    const wrapped = {
      ...raw,
      toObject() {
        const plain = { ...this };
        delete plain.toObject;
        delete plain.save;
        return plain;
      },
      async save() {
        const idx = docs.findIndex((d) => String(d._id) === String(this._id));
        const plain = this.toObject();
        plain.updatedAt = new Date();
        if (idx !== -1) docs[idx] = plain;
        return this;
      },
    };
    return wrapped;
  }

  function makeQuery(initialFilter = {}, single = false) {
    let sortSpec = null;
    let skipCount = 0;
    let limitCount = null;
    let selectSpec = null;

    const query = {
      sort(spec) {
        sortSpec = spec;
        return query;
      },
      skip(n) {
        skipCount = n;
        return query;
      },
      limit(n) {
        limitCount = n;
        return query;
      },
      select(spec) {
        selectSpec = spec;
        return query;
      },
      lean() {
        return query;
      },
      then(resolve, reject) {
        try {
          let matched = docs.filter((d) => matchesFilter(d, initialFilter));
          if (sortSpec) {
            const entries = Object.entries(sortSpec);
            matched = [...matched].sort((a, b) => {
              for (const [field, dir] of entries) {
                const av = a[field] instanceof Date ? a[field].getTime() : a[field];
                const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
                if (av < bv) return dir >= 0 ? -1 : 1;
                if (av > bv) return dir >= 0 ? 1 : -1;
              }
              return 0;
            });
          }
          if (skipCount > 0) matched = matched.slice(skipCount);
          if (limitCount !== null) matched = matched.slice(0, limitCount);
          if (selectSpec && typeof selectSpec === "string") {
            const fields = selectSpec.split(/\s+/).filter(Boolean);
            matched = matched.map((d) => {
              const out = { _id: d._id };
              for (const f of fields) out[f] = d[f];
              return out;
            });
          }
          if (single) {
            resolve(matched[0] ? wrapDoc(cloneVal(matched[0])) : null);
          } else {
            resolve(matched.map((d) => wrapDoc(cloneVal(d))));
          }
        } catch (err) {
          reject(err);
        }
      },
    };
    return query;
  }

  return {
    name,
    _docs: docs,
    find(filter = {}) {
      return makeQuery(filter, false);
    },
    findOne(filter = {}) {
      return makeQuery(filter, true);
    },
    findById(id) {
      return makeQuery({ _id: id }, true);
    },
    async countDocuments(filter = {}) {
      return docs.filter((d) => matchesFilter(d, filter)).length;
    },
    async create(payload) {
      const now = new Date();
      const doc = {
        _id: payload._id ? cloneVal(payload._id) : new mongoose.Types.ObjectId(),
        ...cloneVal(payload),
        createdAt: payload.createdAt || now,
        updatedAt: payload.updatedAt || now,
      };
      for (const uk of uniqueKeys) {
        const exists = docs.some((d) => uk.every((k) => String(d[k]) === String(doc[k])));
        if (exists) {
          throw Object.assign(new Error("Duplicate key"), { code: 11000 });
        }
      }
      docs.push(doc);
      byId.set(String(doc._id), doc);
      return wrapDoc(cloneVal(doc));
    },
    async insertMany(items) {
      const inserted = [];
      for (const item of items) {
        const now = new Date();
        const doc = {
          _id: new mongoose.Types.ObjectId(),
          ...cloneVal(item),
          createdAt: now,
          updatedAt: now,
        };
        docs.push(doc);
        byId.set(String(doc._id), doc);
        inserted.push(doc);
      }
      return inserted;
    },
    async updateOne(filter, update) {
      const target = docs.find((d) => matchesFilter(d, filter));
      if (target) {
        applyUpdate(target, update);
        return { matchedCount: 1, modifiedCount: 1 };
      }
      return { matchedCount: 0, modifiedCount: 0 };
    },
    async updateMany(filter, update) {
      let modified = 0;
      for (const d of docs) {
        if (matchesFilter(d, filter)) {
          applyUpdate(d, update);
          modified += 1;
        }
      }
      return { modifiedCount: modified };
    },
    findByIdAndUpdate(id, update) {
      const target = docs.find((d) => String(d._id) === String(id));
      if (!target) return Promise.resolve(null);
      applyUpdate(target, update);
      return Promise.resolve(wrapDoc(cloneVal(target)));
    },
    async findOneAndUpdate(filter, update, options = {}) {
      let matched = docs.filter((d) => matchesFilter(d, filter));
      if (options.sort) {
        const entries = Object.entries(options.sort);
        matched = [...matched].sort((a, b) => {
          for (const [field, dir] of entries) {
            const av = a[field] instanceof Date ? a[field].getTime() : a[field];
            const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
            if (av < bv) return dir >= 0 ? -1 : 1;
            if (av > bv) return dir >= 0 ? 1 : -1;
          }
          return 0;
        });
      }
      const target = matched[0];
      if (!target) return null;
      const returnAfter = options.returnDocument === "after" || options.new === true;
      const before = returnAfter ? null : wrapDoc(cloneVal(target));
      applyUpdate(target, update);
      return returnAfter ? wrapDoc(cloneVal(target)) : before;
    },
    async deleteMany(filter) {
      let removed = 0;
      for (let i = docs.length - 1; i >= 0; i -= 1) {
        if (matchesFilter(docs[i], filter)) {
          docs.splice(i, 1);
          removed += 1;
        }
      }
      return { deletedCount: removed };
    },
    async bulkWrite(ops) {
      let upsertedCount = 0;
      let modifiedCount = 0;
      // Fast lookup map when filtering by _id or normalizedUrl
      const byNormalizedUrl = new Map();
      if (docs.length > 0 && docs[0].normalizedUrl !== undefined) {
        for (const d of docs) {
          byNormalizedUrl.set(`${d.reportId}:${d.normalizedUrl}`, d);
        }
      }
      for (const op of ops) {
        if (op.updateOne) {
          const { filter, update, upsert } = op.updateOne;
          let existing = null;
          if (filter._id && Object.keys(filter).length === 1) {
            existing = byId.get(String(filter._id)) || null;
          } else if (filter.reportId && filter.normalizedUrl && Object.keys(filter).length === 2) {
            existing = byNormalizedUrl.get(`${filter.reportId}:${filter.normalizedUrl}`) || null;
          } else {
            existing = docs.find((d) => matchesFilter(d, filter));
          }
          if (existing) {
            if (update.$set || update.$inc) {
              applyUpdate(existing, update);
              modifiedCount += 1;
            }
          } else if (upsert) {
            const now = new Date();
            const created = {
              _id: new mongoose.Types.ObjectId(),
              ...cloneVal(filter),
              ...(update.$setOnInsert ? cloneVal(update.$setOnInsert) : {}),
              ...(update.$set ? cloneVal(update.$set) : {}),
              createdAt: now,
              updatedAt: now,
            };
            docs.push(created);
            byId.set(String(created._id), created);
            if (created.normalizedUrl !== undefined) {
              byNormalizedUrl.set(`${created.reportId}:${created.normalizedUrl}`, created);
            }
            upsertedCount += 1;
          }
        }
      }
      return { upsertedCount, modifiedCount };
    },
    async distinct(field, filter = {}) {
      const seen = new Set();
      const values = [];
      for (const d of docs) {
        if (matchesFilter(d, filter) && d[field] !== undefined) {
          const key = String(d[field]);
          if (!seen.has(key)) {
            seen.add(key);
            values.push(d[field]);
          }
        }
      }
      return values;
    },
    async aggregate(pipeline) {
      function evalAggPath(doc, expr) {
        if (typeof expr !== "string" || !expr.startsWith("$")) return expr;
        const parts = expr.slice(1).split(".");
        let cur = doc;
        for (const part of parts) {
          if (cur == null || typeof cur !== "object") return null;
          cur = cur[part];
        }
        return cur === undefined ? null : cur;
      }
      function evalAggExpr(doc, expr) {
        if (expr === null || expr === undefined) return null;
        if (typeof expr === "string") {
          return expr.startsWith("$") ? evalAggPath(doc, expr) : expr;
        }
        if (typeof expr !== "object") return expr;
        if (expr.$ifNull) {
          const [primary, fallback] = expr.$ifNull;
          const val = evalAggExpr(doc, primary);
          return val !== null && val !== undefined
            ? val
            : evalAggExpr(doc, fallback);
        }
        if (expr.$eq) {
          const [a, b] = expr.$eq;
          return evalAggExpr(doc, a) === evalAggExpr(doc, b);
        }
        if (expr.$ne) {
          const [a, b] = expr.$ne;
          return evalAggExpr(doc, a) !== evalAggExpr(doc, b);
        }
        if (expr.$cond) {
          const [cond, tVal, fVal] = expr.$cond;
          return evalAggExpr(doc, cond)
            ? evalAggExpr(doc, tVal)
            : evalAggExpr(doc, fVal);
        }
        return expr;
      }

      let current = [...docs];
      for (const stage of pipeline) {
        if (stage.$match) {
          current = current.filter((d) => matchesFilter(d, stage.$match));
        } else if (stage.$group) {
          const groups = new Map();
          const idExpr = stage.$group._id;
          for (const doc of current) {
            const keyVal =
              idExpr === null
                ? "__all__"
                : typeof idExpr === "string" && idExpr.startsWith("$")
                  ? doc[idExpr.slice(1)]
                  : idExpr;
            const mapKey = keyVal === null ? "__null__" : String(keyVal);
            if (!groups.has(mapKey)) {
              groups.set(mapKey, { _id: keyVal, _items: [] });
            }
            groups.get(mapKey)._items.push(doc);
          }
          const out = [];
          for (const grp of groups.values()) {
            const row = { _id: grp._id };
            for (const [accKey, expr] of Object.entries(stage.$group)) {
              if (accKey === "_id") continue;
              if (expr.$sum === 1) {
                row[accKey] = grp._items.length;
              } else if (expr.$sum && typeof expr.$sum === "object") {
                row[accKey] = grp._items.reduce(
                  (sum, item) => sum + Number(evalAggExpr(item, expr.$sum) ?? 0),
                  0
                );
              }
            }
            out.push(row);
          }
          current = out;
        }
      }
      return current;
    },
  };
}

function createTestLegacyAuthMiddleware() {
  const legacyOrgId = "6b124b0aed5d560d18420001";
  return {
    requireAuth(req, _res, next) {
      const role = String(req.headers["x-admin-role"] || "member").trim().toLowerCase();
      req.organizationId = legacyOrgId;
      req.user = {
        uid: "test-legacy-uid",
        email: "legacy-test@workreports.local",
        name: "Legacy Test",
        role,
        organizationId: legacyOrgId,
        organizationName: "Legacy Test Organization",
        organizationRole: "owner",
        emailVerified: true,
        provider: "password",
      };
      next();
    },
    requireSuperAdmin(req, res, next) {
      if (req.headers["x-preview-token"] || req.query?.token) {
        return res.status(403).json({ success: false, message: "Forbidden preview access" });
      }
      const role = String(req.headers["x-admin-role"] || "").trim().toLowerCase();
      if (role !== "super_admin") {
        return res.status(403).json({ success: false, message: "Forbidden" });
      }
      req.adminActor = String(req.headers["x-admin-actor"] || "super_admin");
      return next();
    },
  };
}

function createTestEnvironment(metaFetcherOverride = null) {
  const models = {
    Client: createMemoryModel("Client"),
    Report: createMemoryModel("Report", [["publicToken"]]),
    ClientPreviewToken: createMemoryModel("ClientPreviewToken", [["token"]]),
    WorkEntry: createMemoryModel("WorkEntry", [["reportId", "normalizedUrl"]]),
    ImportJob: createMemoryModel("ImportJob"),
    ImportJobItem: createMemoryModel("ImportJobItem"),
    FailedImportItem: createMemoryModel("FailedImportItem"),
    User: createMemoryModel("User", [["uid"]]),
  };

  const enqueuedJobIds = [];
  const defaultMeta = new MetaApiService();

  const mockMetaService = metaFetcherOverride || {
    async fetchPostMetrics({ normalizedUrl, platform, inferredCategory, pageName, pagePostId }) {
      return defaultMeta.buildMockResponse({
        normalizedUrl,
        platform,
        inferredCategory,
        pageName,
        pagePostId,
      });
    },
  };

  const legacyOrgId = "6b124b0aed5d560d18420001";
  const rawReportService = createReportService(models);
  const reportService = {
    ...rawReportService,
    createClient(payload, opts = {}) {
      return rawReportService.createClient(payload, {
        organizationId: legacyOrgId,
        ...opts,
      });
    },
  };
  const importService = createImportService({
    ...models,
    enqueueImportJob: async (jobId) => {
      enqueuedJobIds.push(String(jobId));
    },
    maxUrls: 20000,
  });

  const app = createApp({
    reportService,
    importService,
    authMiddleware: createTestLegacyAuthMiddleware(),
  });

  return {
    models,
    enqueuedJobIds,
    reportService,
    importService,
    mockMetaService,
    app,
    async startHttp() {
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      return {
        baseUrl: `http://127.0.0.1:${port}/api`,
        close: () => new Promise((resolve) => server.close(resolve)),
      };
    },
  };
}

test("MetaApiService error classification, fallback, & null-safe metric behavior", async () => {
  const expiredErr = classifyAxiosOrMetaError({
    response: { status: 400, data: { error: { code: 190, error_subcode: 463, message: "Error validating access token: Session has expired" } } },
  });
  assert.equal(expiredErr.retryable, false);
  assert.equal(expiredErr.code, "META_TOKEN_EXPIRED");

  const role2faErr = classifyAxiosOrMetaError({
    response: { status: 400, data: { error: { code: 190, error_subcode: 492, message: "The user must be an administrator, editor, or moderator of the page in order to impersonate it. If the page business requires Two Factor Authentication, the user also needs to enable Two Factor Authentication." } } },
  });
  assert.equal(role2faErr.retryable, false);
  assert.equal(role2faErr.code, "META_PAGE_ROLE_OR_2FA_REQUIRED");

  const rateErr = classifyAxiosOrMetaError({
    response: { status: 429, data: { error: { code: 4, message: "Application request limit reached" } } },
  });
  assert.equal(rateErr.retryable, true);

  const netErr = classifyAxiosOrMetaError({ code: "ECONNRESET", message: "socket hang up" });
  assert.equal(netErr.retryable, true);

  // Verify Facebook Graph 190/492 falls back to public SSR extractor cleanly without fabricating views on static post
  const fallbackMeta = new MetaApiService({
    httpClient: {
      async get() {
        const err = new Error("Request failed with status code 400");
        err.response = {
          status: 400,
          data: {
            error: {
              code: 190,
              error_subcode: 492,
              message: "The user must be an administrator, editor, or moderator of the page",
            },
          },
        };
        throw err;
      },
    },
    publicHttpClient: {
      async get() {
        return {
          status: 200,
          data: '<html><meta property="og:title" content="Sample Page" /><script>"reaction_count":{"count":97},"total_comment_count":3,"share_count":{"count":5}</script></html>',
        };
      },
    },
  });

  const fbStatic = await fallbackMeta.fetchPostMetrics({
    normalizedUrl: "https://facebook.com/SamplePage/posts/12345/",
    platform: "Facebook",
    inferredCategory: "Static Post",
    pageName: "SamplePage",
    pagePostId: "12345",
  });
  assert.equal(fbStatic.likes, 97);
  assert.equal(fbStatic.comments, 3);
  assert.equal(fbStatic.shares, 5);
  assert.equal(fbStatic.views, null);
  assert.equal(fbStatic.metricDetails.views.status, "not_applicable");
  assert.equal(fbStatic.dataSource, "Facebook Public Live Data");

  const meta = new MetaApiService();
  const staticIg = meta.buildMockResponse({
    normalizedUrl: "https://instagram.com/p/ABC123/",
    platform: "Instagram",
    inferredCategory: "Static Post",
    pageName: "@acme",
    pagePostId: "ABC123",
  });
  assert.equal(staticIg.views, null, "Static Instagram posts must not fabricate views");
  assert.equal(staticIg.shares, null, "Instagram posts must not fabricate shares");
  assert.equal(staticIg.metricDetails.views.status, "not_applicable");
});

test("Client/Report CRUD, data isolation, and preview token lifecycle", async () => {
  const env = createTestEnvironment();
  const srv = await env.startHttp();

  try {
    // 1. Create two isolated clients
    const c1Res = await fetch(`${srv.baseUrl}/clients`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Client Alpha", accountManager: "Marcus" }),
    });
    assert.equal(c1Res.status, 201);
    const { client: clientA } = await c1Res.json();

    const c2Res = await fetch(`${srv.baseUrl}/clients`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Client Beta" }),
    });
    const { client: clientB } = await c2Res.json();

    // 2. Create Draft report under Client Alpha
    const rRes = await fetch(`${srv.baseUrl}/clients/${clientA.id}/reports`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Alpha Nov Report",
        projectName: "Alpha Reels",
        status: "Draft",
      }),
    });
    assert.equal(rRes.status, 201);
    const { report } = await rRes.json();
    assert.equal(report.status, "Draft");

    // 3. Enforce client/report isolation: Client Beta cannot access Client Alpha's report
    const crossRes = await fetch(
      `${srv.baseUrl}/clients/${clientB.id}/reports/${report.id}`
    );
    assert.equal(crossRes.status, 404);

    // 4. Draft report is blocked from public preview unless ?preview=true
    const draftPublicRes = await fetch(
      `${srv.baseUrl}/client-reports/${report.publicToken}`
    );
    assert.equal(draftPublicRes.status, 403);

    // 5. Publish report, then public preview succeeds
    const pubRes = await fetch(
      `${srv.baseUrl}/clients/${clientA.id}/reports/${report.id}/toggle-publish`,
      { method: "POST" }
    );
    const { report: publishedReport } = await pubRes.json();
    assert.equal(publishedReport.status, "Published");

    const livePublicRes = await fetch(
      `${srv.baseUrl}/client-reports/${publishedReport.publicToken}`
    );
    assert.equal(livePublicRes.status, 200);
    const liveBody = await livePublicRes.json();
    assert.equal(liveBody.client.name, "Client Alpha");
    assert.equal(liveBody.report.id, undefined, "Public preview must not expose internal report ID");
    assert.equal(liveBody.client.id, undefined, "Public preview must not expose internal client ID");

    const publicExportRes = await fetch(
      `${srv.baseUrl}/client-reports/${publishedReport.publicToken}/export`
    );
    assert.equal(publicExportRes.status, 200);
    assert.match(publicExportRes.headers.get("content-type"), /text\/csv/);

    // 6. Regenerate preview token -> old token returns 410 Gone, new token returns 200
    const oldToken = publishedReport.publicToken;
    const newLinkRes = await fetch(
      `${srv.baseUrl}/clients/${clientA.id}/reports/${report.id}/new-link`,
      { method: "POST" }
    );
    const { publicToken: newToken } = await newLinkRes.json();
    assert.notEqual(newToken, oldToken);

    const revokedRes = await fetch(`${srv.baseUrl}/client-reports/${oldToken}`);
    assert.equal(revokedRes.status, 410);

    const validNewRes = await fetch(`${srv.baseUrl}/client-reports/${newToken}`);
    assert.equal(validNewRes.status, 200);
  } finally {
    await srv.close();
  }
});

test("Single-link, bulk-paste, duplicate detection, failures, retry, and cancellation", async () => {
  // Simulate transient failure on first attempt for a specific URL, permanent error for invalid URL
  const transientAttemptCounts = new Map();
  const customMeta = {
    async fetchPostMetrics({ normalizedUrl, platform, inferredCategory, pageName, pagePostId }) {
      if (normalizedUrl.includes("flaky_reel")) {
        const count = (transientAttemptCounts.get(normalizedUrl) || 0) + 1;
        transientAttemptCounts.set(normalizedUrl, count);
        if (count <= 2) {
          throw classifyAxiosOrMetaError({
            response: { status: 429, data: { error: { code: 4, message: "Rate limit" } } },
          });
        }
      }
      if (normalizedUrl.includes("private_post")) {
        throw classifyAxiosOrMetaError({
          response: { status: 404, data: { error: { code: 100, message: "Post not found" } } },
        });
      }
      return new MetaApiService().buildMockResponse({
        normalizedUrl,
        platform,
        inferredCategory,
        pageName,
        pagePostId,
      });
    },
  };

  const env = createTestEnvironment(customMeta);
  const srv = await env.startHttp();

  try {
    const client = await env.reportService.createClient({ name: "Social Brand" });
    const report = await env.reportService.createReport(client.id, {
      title: "Dec Campaign",
      status: "Published",
    });

    // A. Single-link import with tracking params
    const oneRes = await fetch(
      `${srv.baseUrl}/clients/${client.id}/reports/${report.id}/imports`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: "https://www.instagram.com/reel/C11111/?utm_source=ig_web_copy_link",
          defaultDate: "2026-12-01",
          defaultCategory: "Reel",
        }),
      }
    );
    assert.equal(oneRes.status, 202);
    const { job: oneJob } = await oneRes.json();
    await processImportJob(oneJob.id, {
      ...env.models,
      metaApiService: customMeta,
      delayMs: 0,
      baseBackoffMs: 0,
    });

    const oneStatus = await (
      await fetch(`${srv.baseUrl}/clients/${client.id}/reports/${report.id}/imports/${oneJob.id}`)
    ).json();
    assert.equal(oneStatus.job.successful, 1);

    // B. Bulk-paste: 1 duplicate (same normalized URL without utm), 1 valid, 1 flaky (exhausts 2 retries), 1 invalid URL, 1 permanent 404
    const bulkRes = await fetch(
      `${srv.baseUrl}/clients/${client.id}/reports/${report.id}/imports`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          urls: [
            "https://instagram.com/reel/C11111/", // duplicate in DB
            "https://www.instagram.com/p/Static99/", // valid static post
            "https://www.instagram.com/p/Static99/?igshid=abc", // in-batch duplicate
            "https://www.instagram.com/reel/flaky_reel/", // transient error -> fails with maxRetries=2 then recovers on retry
            "https://www.instagram.com/reel/private_post/", // permanent error
            "https://youtube.com/watch?v=unsupported", // upfront unsupported platform
          ],
          defaultDate: "2026-12-01",
        }),
      }
    );
    assert.equal(bulkRes.status, 202);
    const { job: bulkJob } = await bulkRes.json();
    assert.equal(bulkJob.total, 6);
    assert.equal(bulkJob.duplicate, 2);
    assert.equal(bulkJob.failed, 1); // upfront invalid platform
    assert.equal(bulkJob.pending, 3);

    await processImportJob(bulkJob.id, {
      ...env.models,
      metaApiService: customMeta,
      delayMs: 0,
      maxRetries: 2,
      baseBackoffMs: 0,
    });

    const jobAfterRun = await (
      await fetch(`${srv.baseUrl}/clients/${client.id}/reports/${report.id}/imports/${bulkJob.id}`)
    ).json();
    assert.equal(jobAfterRun.job.status, "completed_with_errors");
    assert.equal(jobAfterRun.job.successful, 1);
    assert.equal(jobAfterRun.job.failed, 3);
    assert.equal(jobAfterRun.job.duplicate, 2);

    // Inspect failures: only 1 is retryable (flaky_reel)
    const failRes = await (
      await fetch(`${srv.baseUrl}/clients/${client.id}/reports/${report.id}/imports/${bulkJob.id}/failures`)
    ).json();
    assert.equal(failRes.items.length, 3);
    assert.equal(failRes.retryableCount, 1);

    // Retry eligible failure (flaky_reel now succeeds on attempt 3)
    const retryRes = await fetch(
      `${srv.baseUrl}/clients/${client.id}/reports/${report.id}/imports/${bulkJob.id}/retry`,
      { method: "POST" }
    );
    assert.equal(retryRes.status, 202);
    const retryBody = await retryRes.json();
    assert.equal(retryBody.retriedCount, 1);

    await processImportJob(bulkJob.id, {
      ...env.models,
      metaApiService: customMeta,
      delayMs: 0,
      maxRetries: 2,
      baseBackoffMs: 0,
    });

    const jobAfterRetry = await (
      await fetch(`${srv.baseUrl}/clients/${client.id}/reports/${report.id}/imports/${bulkJob.id}`)
    ).json();
    assert.equal(jobAfterRetry.job.successful, 2);
    assert.equal(jobAfterRetry.job.failed, 2);

    // C. Cancellation of queued job
    const cancelSubmit = await fetch(
      `${srv.baseUrl}/clients/${client.id}/reports/${report.id}/imports`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          urls: [
            "https://www.instagram.com/reel/CancelA/",
            "https://www.instagram.com/reel/CancelB/",
          ],
        }),
      }
    );
    const { job: cancelJob } = await cancelSubmit.json();
    const cancelRes = await fetch(
      `${srv.baseUrl}/clients/${client.id}/reports/${report.id}/imports/${cancelJob.id}/cancel`,
      { method: "POST" }
    );
    const cancelBody = await cancelRes.json();
    assert.equal(cancelBody.job.status, "cancelled");
    assert.equal(cancelBody.job.cancelled, 2);
    assert.equal(cancelBody.job.pending, 0);
  } finally {
    await srv.close();
  }
});

test("CSV and XLSX file parsing validation and multipart upload", async () => {
  const env = createTestEnvironment();
  const srv = await env.startHttp();

  try {
    const client = await env.reportService.createClient({ name: "File Client" });
    const report = await env.reportService.createReport(client.id, {
      title: "Spreadsheet Report",
    });

    // 1. Validate CSV & XLSX parsing directly
    const csvBuf = Buffer.from(
      "url,date,category\nhttps://www.instagram.com/reel/CsvReel1/,2026-12-01,Reel\nhttps://www.facebook.com/brand/posts/12345/,2026-12-01,Static Post\n"
    );
    const parsedCsv = parseSpreadsheetBuffer(csvBuf, "sample.csv");
    assert.equal(parsedCsv.sourceType, "csv");
    assert.equal(parsedCsv.rows.length, 2);

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      { url: "https://www.instagram.com/reel/XlsxReel1/", date: "2026-12-01", category: "Reel" },
      { url: "https://www.instagram.com/p/XlsxPost2/", date: "2026-12-01", category: "Static Post" },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, "Work");
    const xlsxBuf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    const parsedXlsx = parseSpreadsheetBuffer(xlsxBuf, "work.xlsx");
    assert.equal(parsedXlsx.sourceType, "xlsx");
    assert.equal(parsedXlsx.rows.length, 2);

    assert.throws(
      () => parseSpreadsheetBuffer(Buffer.from(""), "empty.csv"),
      /empty/i
    );
    assert.throws(
      () => parseSpreadsheetBuffer(Buffer.from("abc"), "bad.txt"),
      /Unsupported file format/i
    );

    // 2. Multipart upload of XLSX via HTTP endpoint
    const form = new FormData();
    form.append(
      "file",
      new Blob([xlsxBuf], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
      "work.xlsx"
    );
    form.append("defaultDate", "2026-12-01");

    const uploadRes = await fetch(
      `${srv.baseUrl}/clients/${client.id}/reports/${report.id}/imports`,
      { method: "POST", body: form }
    );
    assert.equal(uploadRes.status, 202);
    const { job } = await uploadRes.json();
    assert.equal(job.sourceType, "xlsx");
    assert.equal(job.total, 2);
  } finally {
    await srv.close();
  }
});

test("Large 20,000-URL import returns job ID promptly and processes in batches with mock Meta API", async () => {
  const env = createTestEnvironment();
  const srv = await env.startHttp();

  try {
    const client = await env.reportService.createClient({ name: "Scale Enterprise" });
    const report = await env.reportService.createReport(client.id, {
      title: "20K Batch Stress Report",
      status: "Published",
    });

    // Build 20,000 mock URLs (19,900 unique + 100 duplicates)
    const urls = [];
    for (let i = 0; i < 19900; i += 1) {
      urls.push(
        i % 2 === 0
          ? `https://www.instagram.com/reel/MockReel_${i}/`
          : `https://www.instagram.com/p/MockPost_${i}/`
      );
    }
    for (let i = 0; i < 100; i += 1) {
      urls.push(
        i % 2 === 0
          ? `https://www.instagram.com/reel/MockReel_${i}/?utm_source=dup`
          : `https://www.instagram.com/p/MockPost_${i}/?utm_source=dup`
      );
    }

    const t0 = Date.now();
    const res = await fetch(
      `${srv.baseUrl}/clients/${client.id}/reports/${report.id}/imports`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          urls,
          defaultDate: "2026-12-01",
          defaultStatus: "Published",
        }),
      }
    );
    const elapsedSubmitMs = Date.now() - t0;

    assert.equal(res.status, 202);
    const { job } = await res.json();
    assert.ok(job.id, "Job ID must be returned");
    assert.equal(job.status, "queued");
    assert.equal(job.total, 20000);
    assert.equal(job.duplicate, 100);
    assert.equal(job.pending, 19900);
    assert.ok(
      elapsedSubmitMs < 5000,
      `Expected prompt upload response, took ${elapsedSubmitMs}ms`
    );

    // Run real batch processor over all 19,900 items with mock Meta API (zero real Meta calls)
    const finishedJob = await processImportJob(job.id, {
      ...env.models,
      metaApiService: env.mockMetaService,
      batchSize: 500,
      concurrency: 25,
      delayMs: 0,
      baseBackoffMs: 0,
    });

    assert.equal(finishedJob.status, "completed");
    assert.equal(finishedJob.total, 20000);
    assert.equal(finishedJob.successful, 19900);
    assert.equal(finishedJob.duplicate, 100);
    assert.equal(finishedJob.failed, 0);
    assert.equal(finishedJob.pending, 0);
    assert.equal(finishedJob.processed, 20000);

    // Verify paginated entries endpoint & category counts
    const entriesRes = await (
      await fetch(
        `${srv.baseUrl}/clients/${client.id}/reports/${report.id}/entries?page=1&limit=50&category=Reel`
      )
    ).json();
    assert.equal(entriesRes.entries.length, 50);
    assert.equal(entriesRes.counts.all, 19900);
    assert.equal(entriesRes.counts.reel, 9950);
    assert.equal(entriesRes.counts.staticPost, 9950);

    // Verify CSV export endpoint works over large dataset
    const csvRes = await fetch(
      `${srv.baseUrl}/clients/${client.id}/reports/${report.id}/entries/export?category=Reel`
    );
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get("content-type"), /text\/csv/);
  } finally {
    await srv.close();
  }
});

// Verify clean URL normalization edge cases
test("URL normalizer strips tracking params and rejects invalid hosts", () => {
  const ig = normalizeSocialUrl(
    "https://www.instagram.com/reel/DAbCdEf/?utm_source=ig_web_copy_link&igshid=123"
  );
  assert.equal(ig.isValid, true);
  assert.equal(ig.platform, "Instagram");
  assert.equal(ig.inferredCategory, "Reel");
  assert.equal(ig.normalizedUrl, "https://instagram.com/reel/DAbCdEf/");

  const bad = normalizeSocialUrl("https://example.com/some/page");
  assert.equal(bad.isValid, false);
  assert.equal(bad.errorCode, "UNSUPPORTED_PLATFORM");
});

test("MongoDB-backed worker pauses cleanly on shutdown, reconciles duplicates, and resumes interrupted jobs", async () => {
  const fetchCalls = [];
  const trackingMeta = {
    async fetchPostMetrics(args) {
      fetchCalls.push(args.normalizedUrl);
      return new MetaApiService().buildMockResponse(args);
    },
  };

  const env = createTestEnvironment(trackingMeta);
  const client = await env.reportService.createClient({ name: "Resume Client" });
  const report = await env.reportService.createReport(client.id, {
    title: "Resume Report",
    status: "Published",
  });

  // 1. Singleton worker guard
  const firstStart = startImportWorker();
  const secondStart = startImportWorker();
  assert.equal(firstStart.alreadyInitialized, false);
  assert.equal(secondStart.alreadyInitialized, true);

  // 2. Submit 4 URLs and simulate shutdown after the first batch of 2
  const job = await env.importService.submitImport({
    clientId: client.id,
    reportId: report.id,
    sourceType: "bulk_paste",
    rows: [
      { url: "https://www.instagram.com/reel/Resume1/" },
      { url: "https://www.instagram.com/reel/Resume2/" },
      { url: "https://www.instagram.com/reel/Resume3/" },
      { url: "https://www.instagram.com/reel/Resume4/" },
    ],
  });

  let stopAfterFirstBatch = false;
  await processImportJob(job.id, {
    ...env.models,
    metaApiService: trackingMeta,
    batchSize: 2,
    concurrency: 2,
    delayMs: 0,
    baseBackoffMs: 0,
    shouldStop: () => {
      if (stopAfterFirstBatch) return true;
      stopAfterFirstBatch = true;
      return false;
    },
  });

  const pausedJob = await env.models.ImportJob.findById(job.id);
  assert.equal(pausedJob.status, "processing");
  assert.equal(pausedJob.successful, 2);
  assert.equal(pausedJob.pending, 2);

  // Also simulate a crash where Resume3 was written to WorkEntry before ImportJobItem updated
  await env.models.WorkEntry.create({
    clientId: client._id || new mongoose.Types.ObjectId(client.id),
    reportId: report._id || new mongoose.Types.ObjectId(report.id),
    postUrl: "https://www.instagram.com/reel/Resume3/",
    normalizedUrl: "https://instagram.com/reel/Resume3/",
    platform: "Instagram",
    date: "2026-12-01",
    category: "Reel",
  });

  // 3. Resume interrupted jobs on simulated startup
  const resumedIds = await resumeInterruptedImportJobs({
    ImportJob: env.models.ImportJob,
    processImportJob: (id, opts) =>
      processImportJob(id, {
        ...env.models,
        metaApiService: trackingMeta,
        batchSize: 2,
        concurrency: 2,
        delayMs: 0,
        baseBackoffMs: 0,
        ...opts,
      }),
  });
  assert.deepEqual(resumedIds, [job.id]);

  // Wait briefly for resumed drain loop to finish
  for (let i = 0; i < 30; i += 1) {
    const check = await env.models.ImportJob.findById(job.id);
    if (check.status === "completed") break;
    await new Promise((r) => setTimeout(r, 25));
  }

  const finishedJob = await env.models.ImportJob.findById(job.id);
  assert.equal(finishedJob.status, "completed");
  assert.equal(finishedJob.pending, 0);
  // Resume1, Resume2, Resume4 fetched once each (Resume3 reconciled as already saved)
  assert.equal(fetchCalls.length, 3);
  assert.equal(finishedJob.successful, 3);
  assert.equal(finishedJob.duplicate, 1);

  await stopImportWorker();
});

test("Static post URL normalization supports Facebook and Instagram URL formats", () => {
  const fbPost = normalizeSocialUrl(
    "https://www.facebook.com/acmemedia/posts/pfbid02abc123XYZ/?fbclid=track1"
  );
  assert.equal(fbPost.isValid, true);
  assert.equal(fbPost.platform, "Facebook");
  assert.equal(fbPost.inferredCategory, "Static Post");
  assert.equal(fbPost.pageName, "acmemedia");

  const fbPermalink = normalizeSocialUrl(
    "https://www.facebook.com/permalink.php?story_fbid=987654&id=112233&ref=share"
  );
  assert.equal(fbPermalink.isValid, true);
  assert.equal(fbPermalink.platform, "Facebook");
  assert.equal(fbPermalink.inferredCategory, "Static Post");
  assert.equal(
    fbPermalink.normalizedUrl,
    "https://facebook.com/permalink.php?id=112233&story_fbid=987654"
  );

  const fbPhoto = normalizeSocialUrl(
    "https://www.facebook.com/photo/?fbid=555666777&set=a.111222"
  );
  assert.equal(fbPhoto.isValid, true);
  assert.equal(fbPhoto.platform, "Facebook");
  assert.equal(fbPhoto.inferredCategory, "Static Post");
  assert.equal(fbPhoto.pageName, "Facebook Page");
  assert.equal(fbPhoto.pagePostId, "555666777");

  const fbSharePost = normalizeSocialUrl("https://www.facebook.com/share/p/1XyZ99/");
  assert.equal(fbSharePost.isValid, true);
  assert.equal(fbSharePost.inferredCategory, "Static Post");

  const igPost = normalizeSocialUrl("https://www.instagram.com/brandname/p/C9StaticAbc/?igshid=abc");
  assert.equal(igPost.isValid, true);
  assert.equal(igPost.platform, "Instagram");
  assert.equal(igPost.inferredCategory, "Static Post");
  assert.equal(igPost.pagePostId, "C9StaticAbc");
});

test("Facebook static posts decode captions, extract likes/comments, keep unavailable views null, and handle unresolvable URLs", async () => {
  // 1. Public SSR fallback with escaped unicode, embedded quotes, comma counts, and lookaside thumbnail
  const publicFallbackMeta = new MetaApiService({
    httpClient: {
      async get() {
        const err = new Error("Role error");
        err.response = {
          status: 400,
          data: {
            error: {
              code: 190,
              error_subcode: 492,
              message: "The user must be an administrator, editor, or moderator of the page",
            },
          },
        };
        throw err;
      },
    },
    publicHttpClient: {
      async get(url) {
        if (url.includes("missing_post")) {
          return {
            status: 200,
            data: "<html><title>Facebook</title><body>This content isn't available right now</body></html>",
          };
        }
        return {
          status: 200,
          data: `<html>
            <meta property="og:title" content="Big launch day | BrandPage" />
            <meta property="og:description" content="1,250 likes, 45 comments - Check out our &quot;IPO&quot; update &#x1f680;" />
            <meta property="og:image" content="https://lookaside.fbsbx.com/lookaside/crawler/media/?media_id=777888" />
            <script>
              "owner":{"name":"BrandPage"},
              "message":{"text":"Big news \\u20b937,700 crore \\"milestone\\" \\ud83d\\uddd3\\ufe0f"}
            </script>
          </html>`,
        };
      },
    },
  });

  const fbResult = await publicFallbackMeta.fetchFacebookPublic({
    postUrl: "https://facebook.com/BrandPage/posts/123456/",
    inferredCategory: "Static Post",
    pageName: "BrandPage",
    pagePostId: "123456",
  });
  assert.equal(fbResult.category, "Static Post");
  assert.equal(fbResult.likes, 1250);
  assert.equal(fbResult.comments, 45);
  assert.equal(fbResult.views, null);
  assert.equal(fbResult.metricDetails.views.status, "not_applicable");
  assert.equal(
    fbResult.thumbnail,
    "https://lookaside.fbsbx.com/lookaside/crawler/media/?media_id=777888"
  );
  assert.match(fbResult.caption, /₹37,700 crore "milestone"/);

  // Unresolvable/private Facebook post returns FB_POST_UNAVAILABLE (not META_PAGE_ROLE_OR_2FA_REQUIRED)
  await assert.rejects(
    () =>
      publicFallbackMeta.fetchFacebookPublic({
        postUrl: "https://facebook.com/BrandPage/posts/missing_post/",
        inferredCategory: "Static Post",
        graphError: classifyAxiosOrMetaError({
          response: {
            status: 400,
            data: { error: { code: 190, error_subcode: 492, message: "admin required" } },
          },
        }),
      }),
    (err) => err.code === "FB_POST_UNAVAILABLE"
  );

  // 2. Facebook Graph API Photo node lookup (/photo/?fbid=...)
  const graphMeta = new MetaApiService({
    httpClient: {
      async get(path) {
        if (path === "/me/accounts") {
          return {
            headers: {},
            data: {
              data: [{ id: "1001", name: "Acme Page", access_token: "page_tok" }],
            },
          };
        }
        if (path === "/555666777") {
          return {
            headers: {},
            data: {
              id: "555666777",
              name: "Static photo update",
              images: [{ source: "https://scontent.fbcdn.net/v/static-photo.jpg" }],
              from: { id: "1001", name: "Acme Page" },
              likes: { summary: { total_count: 84 } },
              comments: { summary: { total_count: 12 } },
            },
          };
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    },
  });

  const fbGraphPhoto = await graphMeta.fetchFacebookGraphMetrics({
    normalizedUrl: "https://facebook.com/photo/?fbid=555666777&set=a.111",
    inferredCategory: "Static Post",
    pageName: "Facebook Page",
    pagePostId: "555666777",
    token: "user_tok",
  });
  assert.equal(fbGraphPhoto.likes, 84);
  assert.equal(fbGraphPhoto.comments, 12);
  assert.equal(fbGraphPhoto.views, null);
  assert.equal(fbGraphPhoto.thumbnail, "https://scontent.fbcdn.net/v/static-photo.jpg");
  assert.equal(fbGraphPhoto.page, "Acme Page");
});

test("Instagram static posts handle Graph insights, OpenGraph fallback, hidden/zero likes, unavailable views, and Reels", async () => {
  // 1. Instagram Graph API: carousel static post (views unavailable) + static post with views + Reel with views
  const igGraphMeta = new MetaApiService({
    httpClient: {
      async get(path) {
        if (path === "/me/accounts") {
          return {
            headers: {},
            data: {
              data: [
                {
                  id: "fb_page_1",
                  instagram_business_account: { id: "ig_biz_1", username: "brand_ig" },
                },
              ],
            },
          };
        }
        if (path === "/ig_biz_1/media") {
            return {
              headers: {},
              data: {
                data: [
                  {
                    id: "media_carousel_1",
                    shortcode: "CarStatic1",
                    media_type: "CAROUSEL_ALBUM",
                    media_product_type: "FEED",
                    caption: "Carousel deck #1",
                    username: "brand_ig",
                    like_count: 320,
                    comments_count: 19,
                    children: {
                      data: [{ media_url: "https://scontent.cdninstagram.com/carousel-1.jpg" }],
                    },
                  },
                  {
                    id: "media_img_views",
                    shortcode: "ImgViews2",
                    media_type: "IMAGE",
                    media_product_type: "FEED",
                    caption: "Photo with views",
                    username: "brand_ig",
                    media_url: "https://scontent.cdninstagram.com/photo-2.jpg",
                    like_count: 450,
                    comments_count: 22,
                  },
                  {
                    id: "media_reel_1",
                    shortcode: "ReelVid3",
                    media_type: "VIDEO",
                    media_product_type: "REELS",
                    caption: "Launch Reel",
                    username: "brand_ig",
                    thumbnail_url: "https://scontent.cdninstagram.com/reel-3.jpg",
                    like_count: 900,
                    comments_count: 40,
                  },
                ],
              },
            };
          }
          if (path === "/media_carousel_1/insights") {
            const err = new Error("Metric unsupported for album");
            err.response = { status: 400, data: { error: { code: 100, message: "Unsupported metric" } } };
            throw err;
          }
          if (path === "/media_img_views/insights") {
            return {
              headers: {},
              data: { data: [{ name: "views", values: [{ value: 1840 }] }] },
            };
          }
          if (path === "/media_reel_1/insights") {
            return {
              headers: {},
              data: { data: [{ name: "views", values: [{ value: 12500 }] }] },
            };
          }
          throw new Error(`Unexpected path: ${path}`);
        },
      },
    });

    const carRes = await igGraphMeta.fetchInstagramGraphMetrics({
      normalizedUrl: "https://instagram.com/p/CarStatic1/",
      inferredCategory: "Static Post",
      pageName: "@brand_ig",
      pagePostId: "CarStatic1",
      token: "tok",
    });
    assert.equal(carRes.category, "Static Post");
    assert.equal(carRes.likes, 320);
    assert.equal(carRes.comments, 19);
    assert.equal(carRes.views, null);
    assert.equal(carRes.metricDetails.views.status, "not_applicable");
    assert.equal(carRes.thumbnail, "https://scontent.cdninstagram.com/carousel-1.jpg");

    const imgWithViews = await igGraphMeta.fetchInstagramGraphMetrics({
      normalizedUrl: "https://instagram.com/p/ImgViews2/",
      inferredCategory: "Static Post",
      pageName: "@brand_ig",
      pagePostId: "ImgViews2",
      token: "tok",
    });
    assert.equal(imgWithViews.category, "Static Post");
    assert.equal(imgWithViews.views, 1840);
    assert.equal(imgWithViews.metricDetails.views.status, "verified");

    const reelRes = await igGraphMeta.fetchInstagramGraphMetrics({
      normalizedUrl: "https://instagram.com/reel/ReelVid3/",
      inferredCategory: "Reel",
      pageName: "@brand_ig",
      pagePostId: "ReelVid3",
      token: "tok",
    });
    assert.equal(reelRes.category, "Reel");
    assert.equal(reelRes.views, 12500);
    assert.equal(reelRes.likes, 900);

  // 2. Instagram Public Fallback: OpenGraph fallback, 0 likes vs hidden likes (-1), and unresolvable broken URL
  const igPublicMeta = new MetaApiService({
    publicHttpClient: {
      async get(url) {
        if (url.includes("BrokenIg1") && url.includes("embed")) {
          return { status: 200, data: "<html>The link to this photo or video may be broken.</html>" };
        }
        if (url.includes("HiddenLikes2")) {
          return {
            status: 200,
            data: `<html>
              <script>"username":"creator_two","like_count":-1,"comment_count":8</script>
              <img class="EmbeddedMediaImage" src="https://scontent.cdninstagram.com/hidden.jpg" />
              <div class="Caption">Hidden likes post</div>
            </html>`,
          };
        }
        if (url.includes("OgStatic3") && url.includes("embed")) {
          return { status: 200, data: "<html><div>Embed shell without counts</div></html>" };
        }
        if (url.includes("OgStatic3")) {
          return {
            status: 200,
            data: `<html>
              <meta property="og:description" content="2,450 likes, 31 comments - acme_ig on Dec 1, 2026: &quot;Static launch creative&quot;" />
              <meta property="og:image" content="https://scontent.cdninstagram.com/og-static.jpg" />
            </html>`,
          };
        }
        if (url.includes("ZeroLikes4")) {
          return {
            status: 200,
            data: `<html>
              <script>"username":"zero_brand","like_count":0,"comment_count":2</script>
              <img class="EmbeddedMediaImage" src="https://scontent.cdninstagram.com/zero.jpg" />
            </html>`,
          };
        }
        return { status: 200, data: "<html></html>" };
      },
    },
  });

  const ogStatic = await igPublicMeta.fetchInstagramPublic({
    postUrl: "https://instagram.com/p/OgStatic3/",
    inferredCategory: "Static Post",
  });
  assert.equal(ogStatic.category, "Static Post");
  assert.equal(ogStatic.likes, 2450);
  assert.equal(ogStatic.comments, 31);
  assert.equal(ogStatic.views, null);
  assert.equal(ogStatic.thumbnail, "https://scontent.cdninstagram.com/og-static.jpg");
  assert.equal(ogStatic.caption, "Static launch creative");
  assert.equal(ogStatic.page, "@acme_ig");
  assert.equal(ogStatic.metricStatus, "verified");

  const hiddenLikes = await igPublicMeta.fetchInstagramPublic({
    postUrl: "https://instagram.com/p/HiddenLikes2/",
    inferredCategory: "Static Post",
  });
  assert.equal(hiddenLikes.likes, null, "Hidden likes (-1) must remain null");
  assert.equal(hiddenLikes.comments, 8);
  assert.equal(hiddenLikes.views, null);
  assert.equal(hiddenLikes.metricDetails.likes.status, "unavailable");

  const zeroLikes = await igPublicMeta.fetchInstagramPublic({
    postUrl: "https://instagram.com/p/ZeroLikes4/",
    inferredCategory: "Static Post",
  });
  assert.equal(zeroLikes.likes, 0, "Genuine 0 likes must not be turned into null");
  assert.equal(zeroLikes.comments, 2);

  await assert.rejects(
    () =>
      igPublicMeta.fetchInstagramPublic({
        postUrl: "https://instagram.com/p/BrokenIg1/",
        inferredCategory: "Static Post",
      }),
    (err) => err.code === "IG_POST_UNAVAILABLE"
  );
});

test("Media thumbnail proxy serves Meta CDN/lookaside images and blocks non-Meta hosts", async () => {
  const app = createApp({
    reportService: createReportService({}),
    importService: createImportService({}),
    mediaOptions: {
      httpClient: {
        async get(url, config) {
          if (url.includes("lookaside.fbsbx.com") && url.includes("good")) {
            assert.match(config.headers["User-Agent"], /facebookexternalhit/);
            return {
              status: 200,
              headers: { "content-type": "image/jpeg" },
              data: Buffer.from("fake-jpeg-bytes"),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            data: Buffer.from("<html>login gate</html>"),
          };
        },
      },
    },
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  try {
    const okRes = await fetch(
      `${baseUrl}/media/thumbnail?url=${encodeURIComponent(
        "https://lookaside.fbsbx.com/lookaside/crawler/media/?media_id=good123"
      )}`
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "image/jpeg");
    assert.equal(await okRes.text(), "fake-jpeg-bytes");

    const htmlGateRes = await fetch(
      `${baseUrl}/media/thumbnail?url=${encodeURIComponent(
        "https://lookaside.fbsbx.com/lookaside/crawler/media/?media_id=gated"
      )}`
    );
    assert.equal(htmlGateRes.status, 404);

    const blockedHostRes = await fetch(
      `${baseUrl}/media/thumbnail?url=${encodeURIComponent("https://example.com/evil.jpg")}`
    );
    assert.equal(blockedHostRes.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Public client preview endpoint returns paginated batches with hasMore, unique keys, and full filtered stats", async () => {
  const env = createTestEnvironment();
  const srv = await env.startHttp();

  try {
    const client = await env.reportService.createClient({ name: "Preview Brand" });
    const report = await env.reportService.createReport(client.id, {
      title: "Infinite Scroll Report",
      status: "Published",
    });

    // Seed 28 entries (14 Reels, 14 Static Posts)
    const docs = [];
    for (let i = 1; i <= 28; i += 1) {
      const isReel = i % 2 === 0;
      docs.push({
        clientId: new mongoose.Types.ObjectId(client.id),
        reportId: new mongoose.Types.ObjectId(report.id),
        postUrl: `https://www.facebook.com/page/posts/${1000 + i}`,
        normalizedUrl: `https://facebook.com/page/posts/${1000 + i}/`,
        platform: "Facebook",
        deliverable: `Post #${i}`,
        caption: `Caption for post #${i}`,
        date: `2026-12-${String(((i - 1) % 5) + 1).padStart(2, "0")}`,
        category: isReel ? "Reel" : "Static Post",
        pagePostId: String(1000 + i),
        page: "PreviewBrand",
        views: isReel ? 500 : null,
        likes: 10,
        shares: 1,
        comments: 2,
        status: "Published",
      });
    }
    await env.models.WorkEntry.insertMany(docs);

    const p1 = await (
      await fetch(`${srv.baseUrl}/client-reports/${report.publicToken}?page=1&limit=12`)
    ).json();
    assert.equal(p1.entries.length, 12);
    assert.equal(p1.pagination.page, 1);
    assert.equal(p1.pagination.total, 28);
    assert.equal(p1.pagination.totalPages, 3);
    assert.equal(p1.pagination.hasMore, true);
    assert.equal(p1.stats.totalEntries, 28);
    assert.equal(p1.stats.totalLikes, 280);
    assert.equal(p1.stats.totalViews, 7000);

    const p2 = await (
      await fetch(`${srv.baseUrl}/client-reports/${report.publicToken}?page=2&limit=12`)
    ).json();
    assert.equal(p2.entries.length, 12);
    assert.equal(p2.pagination.hasMore, true);

    const p3 = await (
      await fetch(`${srv.baseUrl}/client-reports/${report.publicToken}?page=3&limit=12`)
    ).json();
    assert.equal(p3.entries.length, 4);
    assert.equal(p3.pagination.hasMore, false);

    // Ensure no duplicate keys across batches
    const allKeys = [...p1.entries, ...p2.entries, ...p3.entries].map((e) => e.key);
    assert.equal(new Set(allKeys).size, 28);

    // Static Post category filter returns accurate filtered stats and batches
    const staticP1 = await (
      await fetch(
        `${srv.baseUrl}/client-reports/${report.publicToken}?page=1&limit=12&category=${encodeURIComponent("Static Post")}`
      )
    ).json();
    assert.equal(staticP1.entries.length, 12);
    assert.equal(staticP1.pagination.total, 14);
    assert.equal(staticP1.pagination.hasMore, true);
    assert.equal(staticP1.stats.totalEntries, 14);
    assert.equal(staticP1.stats.totalViews, null);
    assert.equal(staticP1.stats.totalLikes, 140);
  } finally {
    await srv.close();
  }
});

test("MetaApiService short-circuits non-retryable auth errors, avoids caching retryable errors, and caches page/media lookups", async () => {
  // 1. Non-retryable 190/492 stops on first Graph failure (no directPost/feed calls) and short-circuits subsequent URLs
  const graphPathsCalled = [];
  let publicCallCount = 0;
  const authFailMeta = new MetaApiService({
    httpClient: {
      async get(path) {
        graphPathsCalled.push(path);
        const err = new Error("Role/2FA error");
        err.response = {
          status: 400,
          data: {
            error: {
              code: 190,
              error_subcode: 492,
              message: "The user must be an administrator, editor, or moderator of the page",
            },
          },
        };
        throw err;
      },
    },
    publicHttpClient: {
      async get() {
        publicCallCount += 1;
        return {
          status: 200,
          data: '<html><script>"reaction_count":{"count":12},"total_comment_count":1</script></html>',
        };
      },
    },
  });

  const stats = { graphCalls: 0, graphShortCircuits: 0, publicFallbacks: 0, mediaCacheHits: 0 };
  for (let i = 1; i <= 5; i += 1) {
    const res = await authFailMeta.fetchPostMetrics({
      normalizedUrl: `https://facebook.com/791909800676074/posts/${1000 + i}/`,
      platform: "Facebook",
      inferredCategory: "Static Post",
      stats,
    });
    assert.equal(res.likes, 12);
  }
  assert.equal(graphPathsCalled.length, 1, "Only 1 /me/accounts probe should occur before short-circuiting");
  assert.equal(stats.graphShortCircuits, 4, "Remaining 4 links must short-circuit Graph API");
  assert.equal(publicCallCount, 5);

  // 2. Retryable 429 error must NOT be cached or short-circuited
  let transientAttempt = 0;
  const transientMeta = new MetaApiService({
    httpClient: {
      async get(path) {
        transientAttempt += 1;
        if (transientAttempt === 1) {
          const err = new Error("Rate limit");
          err.response = { status: 429, data: { error: { code: 4, message: "Rate limit" } } };
          throw err;
        }
        if (path === "/me/accounts") {
          return {
            headers: {},
            data: { data: [{ id: "p1", name: "Page 1", access_token: "tok1" }] },
          };
        }
        return {
          headers: {},
          data: {
            id: "p1_777",
            message: "Recovered Graph post",
            reactions: { summary: { total_count: 50 } },
            comments: { summary: { total_count: 4 } },
          },
        };
      },
    },
  });

  await assert.rejects(
    () =>
      transientMeta.fetchPostMetrics({
        normalizedUrl: "https://facebook.com/Page1/posts/777/",
        platform: "Facebook",
        inferredCategory: "Static Post",
      }),
    (err) => err.retryable === true && err.code === "META_RATE_OR_TEMP_4"
  );
  const recovered = await transientMeta.fetchPostMetrics({
    normalizedUrl: "https://facebook.com/Page1/posts/777/",
    platform: "Facebook",
    inferredCategory: "Static Post",
  });
  assert.equal(recovered.likes, 50);
  assert.equal(recovered.dataSource, "Meta Graph API");

  // 3. Cached /media index across multiple IG links + cross-token isolation
  const igCallsByPath = new Map();
  const cachedGraphMeta = new MetaApiService({
    httpClient: {
      async get(path, cfg) {
        const tok = cfg?.params?.access_token || "";
        const key = `${tok}:${path}`;
        igCallsByPath.set(key, (igCallsByPath.get(key) || 0) + 1);
        if (path === "/me/accounts") {
          return {
            headers: {},
            data: {
              data: [
                {
                  id: "pg_1",
                  instagram_business_account: {
                    id: tok === "tokA" ? "ig_acct_A" : "ig_acct_B",
                  },
                },
              ],
            },
          };
        }
        if (path === "/ig_acct_A/media" || path === "/ig_acct_B/media") {
          return {
            headers: {},
            data: {
              data: [
                { id: "m1", shortcode: "Code1", media_type: "IMAGE", like_count: 10, comments_count: 1 },
                { id: "m2", shortcode: "Code2", media_type: "IMAGE", like_count: 20, comments_count: 2 },
                { id: "m3", shortcode: "Code3", media_type: "IMAGE", like_count: 30, comments_count: 3 },
              ],
            },
          };
        }
        return { headers: {}, data: { data: [] } };
      },
    },
  });

  const igStats = { graphCalls: 0, graphShortCircuits: 0, publicFallbacks: 0, mediaCacheHits: 0 };
  for (const sc of ["Code1", "Code2", "Code3"]) {
    await cachedGraphMeta.fetchInstagramGraphMetrics({
      normalizedUrl: `https://instagram.com/p/${sc}/`,
      inferredCategory: "Static Post",
      token: "tokA",
      stats: igStats,
    });
  }
  assert.equal(igCallsByPath.get("tokA:/ig_acct_A/media"), 1, "IG media feed must be fetched once and reused");
  assert.equal(igStats.mediaCacheHits, 2);

  // Different token must not reuse tokA's IG account or media cache
  await cachedGraphMeta.fetchInstagramGraphMetrics({
    normalizedUrl: "https://instagram.com/p/Code1/",
    inferredCategory: "Static Post",
    token: "tokB",
  });
  assert.equal(igCallsByPath.get("tokB:/ig_acct_B/media"), 1);
});

test("Sliding worker pool skips fresh reconcile, keeps concurrency bounded, preserves counters, and reports serverless deferrals", async () => {
  const env = createTestEnvironment();
  const client = await env.reportService.createClient({ name: "Perf Client" });
  const report = await env.reportService.createReport(client.id, {
    title: "Perf Report",
    status: "Published",
  });

  // Track WorkEntry.find calls during processImportJob to verify fresh jobs skip reconciliation
  let workEntryFindCount = 0;
  const origFind = env.models.WorkEntry.find.bind(env.models.WorkEntry);
  env.models.WorkEntry.find = (...args) => {
    workEntryFindCount += 1;
    return origFind(...args);
  };

  let inFlight = 0;
  let maxObservedConcurrency = 0;
  const flakyAttempts = new Map();

  const perfMeta = {
    async fetchPostMetrics({ normalizedUrl, platform, inferredCategory, pageName, pagePostId }) {
      inFlight += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlight);
      try {
        if (normalizedUrl.includes("Post_3")) {
          // Slow item that shouldn't stall fast items in the sliding pool
          await new Promise((r) => setTimeout(r, 40));
          const c = (flakyAttempts.get(normalizedUrl) || 0) + 1;
          flakyAttempts.set(normalizedUrl, c);
          if (c === 1) {
            throw classifyAxiosOrMetaError({ code: "ETIMEDOUT", message: "timeout" });
          }
        } else if (normalizedUrl.includes("Post_7")) {
          throw classifyAxiosOrMetaError({
            response: { status: 404, data: { error: { code: 100, message: "Missing" } } },
          });
        } else {
          await new Promise((r) => setTimeout(r, 10));
        }
        return new MetaApiService().buildMockResponse({
          normalizedUrl,
          platform,
          inferredCategory,
          pageName,
          pagePostId,
        });
      } finally {
        inFlight -= 1;
      }
    },
  };

  const urls = [];
  for (let i = 1; i <= 15; i += 1) {
    urls.push(`https://www.instagram.com/p/Post_${i}/`);
  }
  urls.push("https://www.instagram.com/p/Post_1/?utm_source=dup"); // 1 in-batch duplicate

  const job = await env.importService.submitImport({
    clientId: client.id,
    reportId: report.id,
    sourceType: "bulk_paste",
    rows: urls.map((url, idx) => ({ rowIndex: idx + 1, url })),
  });
  assert.equal(job.total, 16);
  assert.equal(job.duplicate, 1);
  assert.equal(job.pending, 15);

  // Reset counter after submitImport to inspect worker-only WorkEntry.find calls
  workEntryFindCount = 0;

  const finished = await processImportJob(job.id, {
    ...env.models,
    metaApiService: perfMeta,
    batchSize: 6,
    flushSize: 5,
    concurrency: 4,
    delayMs: 0,
    maxRetries: 2,
    baseBackoffMs: 5,
  });

  assert.equal(workEntryFindCount, 0, "Fresh job must skip reconcilePendingItemsWithWorkEntries");
  assert.ok(maxObservedConcurrency >= 2 && maxObservedConcurrency <= 4, `Expected bounded concurrency <= 4, got ${maxObservedConcurrency}`);
  assert.equal(finished.status, "completed_with_errors");
  assert.equal(finished.successful, 14);
  assert.equal(finished.failed, 1);
  assert.equal(finished.duplicate, 1);
  assert.equal(finished.pending, 0);
  assert.equal(finished.processed, 16);

  // Verify serverless enqueueImportJob defers cleanly without firing setImmediate
  const { enqueueImportJob } = await import("../src/queues/importQueue.js");
  const prevVercel = process.env.VERCEL;
  process.env.VERCEL = "1";
  try {
    const res = await enqueueImportJob("fake_job_123");
    assert.equal(res.driver, "mongodb_deferred");
  } finally {
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
  }
});

test("standalone worker atomically claims queued jobs once, recovers interrupted jobs, handles failures, and stops gracefully", async () => {
  const {
    claimNextQueuedJob,
    runWorkerPass,
    createStandaloneWorker,
  } = await import("../worker.js");

  const env = createTestEnvironment();
  const { ImportJob, ImportJobItem, Report, Client } = env.models;

  const client = await Client.create({ name: "Worker Test Client", slug: "worker-test-client" });
  const report = await Report.create({ clientId: client._id, title: "Worker Report" });

  // Seed jobs: cancelled queued (ignored), older queued, newer queued, interrupted processing
  await ImportJob.create({
    clientId: client._id,
    reportId: report._id,
    sourceType: "bulk_paste",
    status: "queued",
    cancelRequested: true,
    totalLinks: 1,
    pending: 1,
    createdAt: new Date("2026-12-01T00:00:00Z"),
  });
  const olderQueued = await ImportJob.create({
    clientId: client._id,
    reportId: report._id,
    sourceType: "bulk_paste",
    status: "queued",
    cancelRequested: false,
    totalLinks: 1,
    pending: 1,
    createdAt: new Date("2026-12-01T01:00:00Z"),
  });
  const interruptedJob = await ImportJob.create({
    clientId: client._id,
    reportId: report._id,
    sourceType: "bulk_paste",
    status: "processing",
    cancelRequested: false,
    totalLinks: 1,
    pending: 1,
    createdAt: new Date("2026-12-01T00:30:00Z"),
  });

  // Two concurrent workers race to claim a single eligible queued job: only one claim succeeds.
  const [claimA, claimB] = await Promise.all([
    claimNextQueuedJob(env.models),
    claimNextQueuedJob(env.models),
  ]);
  const claims = [claimA, claimB].filter(Boolean);
  assert.equal(claims.length, 1);
  assert.equal(String(claims[0]._id), String(olderQueued._id));
  assert.equal(claims[0].status, "processing");
  assert.ok(claims[0].startedAt instanceof Date);

  const newerQueued = await ImportJob.create({
    clientId: client._id,
    reportId: report._id,
    sourceType: "bulk_paste",
    status: "queued",
    cancelRequested: false,
    totalLinks: 1,
    pending: 1,
    createdAt: new Date("2026-12-01T02:00:00Z"),
  });

  // Reset olderQueued back to queued for full pass + recovery verification
  await ImportJob.updateOne({ _id: olderQueued._id }, { $set: { status: "queued" } });

  await ImportJobItem.create({
    jobId: olderQueued._id,
    clientId: client._id,
    reportId: report._id,
    rowIndex: 0,
    originalUrl: "https://www.instagram.com/reel/WORKER1/",
    normalizedUrl: "https://www.instagram.com/reel/WORKER1",
    platform: "Instagram",
    inferredCategory: "Reel",
    state: "pending",
  });

  const errorLogs = [];
  const infoLogs = [];
  const processedCalls = [];
  const testLogger = {
    log: (...args) => infoLogs.push(args.join(" ")),
    error: (...args) => errorLogs.push(args.join(" ")),
  };

  // Run pass with recovery enabled: interrupted + queued jobs processed; newerQueued fails cleanly without crashing loop
  const countProcessed = await runWorkerPass({
    models: env.models,
    recover: true,
    logger: testLogger,
    processJob: async (jobId, opts) => {
      processedCalls.push({ jobId: String(jobId), isRecovery: Boolean(opts.isRecovery) });
      if (String(jobId) === String(newerQueued._id)) {
        throw new Error("Simulated worker pipeline crash");
      }
      if (String(jobId) === String(olderQueued._id)) {
        return processImportJob(jobId, {
          ...env.models,
          metaApiService: {
            async fetchPostMetrics() {
              return {
                platform: "instagram",
                postType: "reel",
                postId: "WORKER1",
                pageName: "Test Creator",
                title: "Worker reel",
                publishedAt: "2026-12-01T10:00:00Z",
                likes: 42,
                comments: 3,
                views: 500,
                metricsStatus: "success",
              };
            },
          },
          delayMs: 0,
          concurrency: 2,
          shouldStop: opts.shouldStop,
          isRecovery: opts.isRecovery,
        });
      }
      await ImportJob.updateOne({ _id: jobId }, { $set: { status: "completed", pending: 0 } });
      return null;
    },
  });

  assert.equal(countProcessed, 3);
  assert.deepEqual(processedCalls, [
    { jobId: String(interruptedJob._id), isRecovery: true },
    { jobId: String(olderQueued._id), isRecovery: false },
    { jobId: String(newerQueued._id), isRecovery: false },
  ]);

  const finishedOlder = await ImportJob.findById(olderQueued._id);
  const failedNewer = await ImportJob.findById(newerQueued._id);
  const entries = await env.models.WorkEntry.find({ reportId: report._id });
  assert.equal(finishedOlder.status, "completed");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].likes, 42);
  assert.equal(failedNewer.status, "failed");
  assert.match(failedNewer.error, /Simulated worker pipeline crash/);
  assert.ok(errorLogs.some((line) => line.includes("Simulated worker pipeline crash")));

  // Verify standalone worker lifecycle: connect -> poll -> graceful SIGTERM stop -> disconnect
  let connected = 0;
  let disconnected = 0;
  const worker = createStandaloneWorker({
    connect: async () => {
      connected += 1;
    },
    disconnect: async () => {
      disconnected += 1;
    },
    models: env.models,
    pollIntervalMs: 100,
    logger: testLogger,
    processJob: async () => null,
  });

  const startPromise = worker.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  await worker.stop("SIGTERM");
  await startPromise;

  assert.equal(connected, 1);
  assert.equal(disconnected, 1);
  assert.equal(worker.isStopping(), true);
});

test("submitImport commits all ImportJobItems before ImportJob becomes claimable, and pending items block completion & recover cleanly", async () => {
  const { createImportService } = await import("../src/services/importService.js");
  const { syncJobCounters } = await import("../src/workers/importProcessor.js");
  const { claimNextQueuedJob, runWorkerPass } = await import("../worker.js");

  const env = createTestEnvironment();
  const { Client, Report, ImportJob, ImportJobItem, WorkEntry, FailedImportItem } = env.models;

  const client = await Client.create({ name: "Race Guard Client", slug: "race-guard-client" });
  const report = await Report.create({ clientId: client._id, title: "Race Guard Report" });

  // Pre-seed one duplicate URL in WorkEntry to verify duplicate handling during recovery & processing
  const existingNorm = normalizeSocialUrl("https://www.instagram.com/reel/EXISTING1/");
  await WorkEntry.create({
    clientId: client._id,
    reportId: report._id,
    postUrl: existingNorm.originalUrl,
    normalizedUrl: existingNorm.normalizedUrl,
    platform: "Instagram",
    date: "2026-12-01",
    category: "Reel",
    status: "Published",
  });

  // Wrap JobItemModel.insertMany with a realistic delay while a worker polls concurrently
  const originalInsertMany = ImportJobItem.insertMany.bind(ImportJobItem);
  let sawItemsOnClaim = false;
  let prematureClaim = null;
  let pollingActive = true;

  ImportJobItem.insertMany = async (items) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return originalInsertMany(items);
  };

  const service = createImportService({
    Client,
    Report,
    WorkEntry,
    ImportJob,
    ImportJobItem,
    FailedImportItem,
    enqueueImportJob: async () => ({ id: "deferred", driver: "mongodb_deferred" }),
  });

  const pollPromise = (async () => {
    while (pollingActive) {
      const claimed = await claimNextQueuedJob(env.models);
      if (claimed) {
        prematureClaim = claimed;
        const itemCountAtClaim = await ImportJobItem.countDocuments({ jobId: claimed._id });
        sawItemsOnClaim = itemCountAtClaim === 3;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })();

  const submittedJob = await service.submitImport({
    clientId: String(client._id),
    reportId: String(report._id),
    sourceType: "bulk_paste",
    rows: [
      { rowIndex: 1, url: "https://www.instagram.com/reel/EXISTING1/" },
      { rowIndex: 2, url: "https://www.instagram.com/reel/NEW_ONE1/" },
      { rowIndex: 3, url: "https://www.instagram.com/p/NEW_TWO2/" },
      { rowIndex: 4, url: "https://www.instagram.com/reel/NEW_THREE3/" },
    ],
  });

  // Wait up to 300ms for polling loop to claim the newly submitted queued job
  for (let i = 0; i < 60 && !prematureClaim; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  pollingActive = false;
  await pollPromise;
  ImportJobItem.insertMany = originalInsertMany;

  assert.ok(prematureClaim, "Worker polling loop must claim the queued job once committed");
  assert.equal(String(prematureClaim._id), String(submittedJob.id));
  assert.equal(
    sawItemsOnClaim,
    true,
    "All 3 ImportJobItem docs must already exist before ImportJob is claimable"
  );

  // Guard 1: syncJobCounters(stringId, ..., { finalize: true }) must NEVER mark completed while pending > 0
  const unfinalized = await syncJobCounters(String(submittedJob.id), env.models, {
    finalize: true,
  });
  assert.equal(unfinalized.status, "queued");
  assert.equal(unfinalized.finishedAt, null);
  assert.equal(unfinalized.pending, 3);

  // Guard 2: Simulate an affected historical stuck job (incorrectly marked completed while items remain pending)
  await ImportJob.updateOne(
    { _id: prematureClaim._id },
    {
      $set: {
        status: "completed",
        finishedAt: new Date(),
        processed: 0,
        successful: 0,
        pending: 0,
      },
    }
  );

  // Guard 3: Interrupt recovery pass after 1 item, then resume in a second recovery pass
  let fetchedInPass1 = 0;
  let stopAfterFirst = false;
  const mockMeta = {
    async fetchPostMetrics({ normalizedUrl, inferredCategory }) {
      return {
        platform: "Instagram",
        category: inferredCategory,
        pagePostId: normalizedUrl.split("/").pop(),
        page: "Test Creator",
        deliverable: normalizedUrl,
        caption: `Caption for ${normalizedUrl}`,
        publishedAt: "2026-12-01T12:00:00Z",
        likes: 100,
        comments: 10,
        views: 1500,
        metricStatus: "verified",
      };
    },
  };

  await runWorkerPass({
    models: env.models,
    recover: true,
    shouldStop: () => stopAfterFirst,
    processJob: async (id, opts) => {
      return processImportJob(id, {
        ...opts,
        delayMs: 0,
        concurrency: 1,
        batchSize: 1,
        flushSize: 1,
        metaApiService: {
          async fetchPostMetrics(req) {
            fetchedInPass1 += 1;
            const res = await mockMeta.fetchPostMetrics(req);
            if (fetchedInPass1 >= 1) {
              stopAfterFirst = true;
            }
            return res;
          },
        },
      });
    },
  });

  const pausedJob = await ImportJob.findById(prematureClaim._id);
  assert.equal(pausedJob.status, "processing", "Interrupted job must remain processing, not completed");
  assert.equal(pausedJob.finishedAt, null);
  assert.equal(pausedJob.successful, 1);
  assert.equal(pausedJob.pending, 2);

  // Pass 2: Recover remaining 2 pending items and complete cleanly
  await runWorkerPass({
    models: env.models,
    recover: true,
    processJob: async (id, opts) =>
      processImportJob(id, {
        ...opts,
        delayMs: 0,
        concurrency: 2,
        batchSize: 5,
        metaApiService: mockMeta,
      }),
  });

  const completedJob = await ImportJob.findById(prematureClaim._id);
  assert.equal(completedJob.status, "completed");
  assert.ok(completedJob.finishedAt instanceof Date);
  assert.equal(completedJob.total, 4);
  assert.equal(completedJob.duplicate, 1);
  assert.equal(completedJob.successful, 3);
  assert.equal(completedJob.failed, 0);
  assert.equal(completedJob.pending, 0);
  assert.equal(completedJob.processed, 4);

  const savedEntries = await WorkEntry.find({ reportId: report._id });
  assert.equal(savedEntries.length, 4, "Original entry + 3 newly processed links must exist");
  const pendingRemaining = await ImportJobItem.countDocuments({
    jobId: prematureClaim._id,
    state: "pending",
  });
  assert.equal(pendingRemaining, 0);
});

test("Instagram Reels with embed-disabled placeholder fall back to canonical OpenGraph metrics, keep unavailable views null, classify 429 retryable, and save valid WorkEntries", async () => {
  const { createImportService } = await import("../src/services/importService.js");
  const env = createTestEnvironment();
  const { Client, Report, WorkEntry, FailedImportItem, ImportJob, ImportJobItem } = env.models;

  const client = await Client.create({ name: "IG Embed Fallback Client", slug: "ig-embed-fallback" });
  const report = await Report.create({ clientId: client._id, title: "IG Embed Fallback Report" });

  const igEmbedMeta = new MetaApiService({
    publicHttpClient: {
      async get(url) {
        if (url.includes("/embed/captioned/")) {
          // Instagram returns ebmMessage even on live public Reels when embeds are restricted
          return {
            status: 200,
            data: '<div class="ebmMessage">The link to this photo or video may be broken, or the post may have been removed.</div>',
          };
        }
        if (url.includes("DfCw2v1kVug")) {
          return {
            status: 200,
            data: `<html>
              <meta name="description" content="0 likes, 0 comments - papify.in on October 28, 2026: &quot;Blockbuster &quot;debut&quot; alert!&quot;. " />
              <meta property="og:title" content="Papify on Instagram: &quot;Blockbuster debut alert!&quot;" />
              <meta property="og:image" content="https://scontent.cdninstagram.com/reel-thumb-1.jpg" />
            </html>`,
          };
        }
        if (url.includes("DfCXQXsiFp8")) {
          return {
            status: 200,
            data: `<html>
              <meta content="7 likes, 1 comments - papify.in on October 28, 2026: &quot;Market debut&quot;." name="description" />
              <meta property="og:image" content="https://scontent.cdninstagram.com/reel-thumb-2.jpg" />
            </html>`,
          };
        }
        if (url.includes("RateLimited99")) {
          const err = new Error("Request failed with status code 429");
          err.response = { status: 429 };
          throw err;
        }
        // Genuinely unavailable/deleted post has no public metrics on the canonical page either
        return {
          status: 200,
          data: "<html><title>Page Not Found • Instagram</title></html>",
        };
      },
    },
  });

  // 1. Direct fetchInstagramPublic on embed-disabled live Reel with 0 likes, 0 comments & generic fallback pageName
  const zeroReel = await igEmbedMeta.fetchInstagramPublic({
    postUrl: "https://instagram.com/reel/DfCw2v1kVug/",
    inferredCategory: "Reel",
    pageName: "Instagram Page",
    pagePostId: "DfCw2v1kVug",
  });
  assert.equal(zeroReel.likes, 0);
  assert.equal(zeroReel.comments, 0);
  assert.equal(zeroReel.views, null, "Unavailable Reel views must remain null");
  assert.equal(zeroReel.page, "@papify.in");
  assert.equal(zeroReel.caption, 'Blockbuster "debut" alert!');
  assert.equal(zeroReel.thumbnail, "https://scontent.cdninstagram.com/reel-thumb-1.jpg");
  assert.equal(zeroReel.metricStatus, "partial");

  // 2. HTTP 429 in OpenGraph step must propagate as retryable (never IG_POST_UNAVAILABLE)
  await assert.rejects(
    () =>
      igEmbedMeta.fetchInstagramPublic({
        postUrl: "https://instagram.com/reel/RateLimited99/",
        inferredCategory: "Reel",
      }),
    (err) => err.code === "HTTP_429" && err.retryable === true
  );

  // 3. End-to-end import: 2 live embed-disabled Reels save as WorkEntries; 1 genuinely unavailable post fails to FailedImportItem
  const service = createImportService({
    Client,
    Report,
    WorkEntry,
    ImportJob,
    ImportJobItem,
    FailedImportItem,
    enqueueImportJob: async () => ({ id: "manual", driver: "mongodb_deferred" }),
  });

  const job = await service.submitImport({
    clientId: String(client._id),
    reportId: String(report._id),
    sourceType: "bulk_paste",
    rows: [
      { rowIndex: 1, url: "https://www.instagram.com/reel/DfCw2v1kVug/" },
      { rowIndex: 2, url: "https://www.instagram.com/reel/DfCXQXsiFp8/" },
      { rowIndex: 3, url: "https://www.instagram.com/reel/DeletedReel999/" },
    ],
  });

  const finished = await processImportJob(job.id, {
    ...env.models,
    metaApiService: igEmbedMeta,
    delayMs: 0,
    concurrency: 2,
    maxRetries: 1,
  });

  assert.equal(finished.status, "completed_with_errors");
  assert.equal(finished.successful, 2);
  assert.equal(finished.failed, 1);

  const savedEntries = await WorkEntry.find({ reportId: report._id });
  assert.equal(savedEntries.length, 2, "Only successful links are saved as WorkEntry records");
  const entryById = new Map(savedEntries.map((e) => [e.pagePostId, e]));
  assert.equal(entryById.get("DfCw2v1kVug").likes, 0);
  assert.equal(entryById.get("DfCw2v1kVug").views, null);
  assert.equal(entryById.get("DfCXQXsiFp8").likes, 7);
  assert.equal(entryById.get("DfCXQXsiFp8").comments, 1);

  const failures = await FailedImportItem.find({ jobId: job._id });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].errorCode, "IG_POST_UNAVAILABLE");
  assert.equal(failures[0].retryable, false);
});

test("Instagram escaped display_url extraction, postUrl thumbnail proxy recovery, and preview pagination thumbnail sanitization work for Static Posts & Reels", async () => {
  const { sanitizeThumbnailUrl } = await import("../src/services/metaApiService.js");
  assert.equal(sanitizeThumbnailUrl("https:"), "");
  assert.equal(
    sanitizeThumbnailUrl("https:\\/\\/scontent.cdninstagram.com\\/v\\/cover.jpg?a=1\\u0026b=2"),
    "https://scontent.cdninstagram.com/v/cover.jpg?a=1&b=2"
  );

  // 1. Escaped-slash display_url in /embed/captioned/ must extract full URL for both Reels and Static Posts
  const escapedEmbedMeta = new MetaApiService({
    publicHttpClient: {
      async get(url) {
        if (url.includes("/reel/EscapedReel1/embed/")) {
          return {
            status: 200,
            data: `<html><script>const x = "{\\"display_url\\":\\"https:\\\\\\/\\\\\\/instagram.fbom12-1.fna.fbcdn.net\\\\\\/v\\\\\\/t51\\\\\\/reel_cover.jpg?stp=dst\\u0026_nc_cat=104\\",\\"like_count\\":12,\\"comment_count\\":1,\\"video_view_count\\":300}";</script></html>`,
          };
        }
        if (url.includes("/p/EscapedStatic2/embed/")) {
          return {
            status: 200,
            data: `<html><script>{"display_url":"https:\\/\\/scontent.cdninstagram.com\\/v\\/static_cover.jpg?a=1\\u0026b=2","like_count":5,"comment_count":0}</script></html>`,
          };
        }
        if (url.includes("/p/MissingThumb3/embed/")) {
          return {
            status: 200,
            data: `<html><script>{"display_url":"https:","like_count":4,"comment_count":1}</script></html>`,
          };
        }
        if (url.includes("/p/MissingThumb3/")) {
          return {
            status: 200,
            data: `<html><meta property="og:image" content="https://scontent.cdninstagram.com/v/og_fallback.jpg?_nc_cat=1&amp;oh=abc" /></html>`,
          };
        }
        return { status: 404, data: "" };
      },
    },
  });

  const reelRes = await escapedEmbedMeta.fetchInstagramPublic({
    postUrl: "https://www.instagram.com/reel/EscapedReel1/",
    inferredCategory: "Reel",
  });
  assert.equal(
    reelRes.thumbnail,
    "https://instagram.fbom12-1.fna.fbcdn.net/v/t51/reel_cover.jpg?stp=dst&_nc_cat=104"
  );

  const staticRes = await escapedEmbedMeta.fetchInstagramPublic({
    postUrl: "https://www.instagram.com/p/EscapedStatic2/",
    inferredCategory: "Static Post",
  });
  assert.equal(
    staticRes.thumbnail,
    "https://scontent.cdninstagram.com/v/static_cover.jpg?a=1&b=2"
  );

  // Truncated display_url ("https:") must be rejected so Step 2 og:image runs instead of saving "https:"
  const fallbackRes = await escapedEmbedMeta.fetchInstagramPublic({
    postUrl: "https://www.instagram.com/p/MissingThumb3/",
    inferredCategory: "Static Post",
  });
  assert.equal(
    fallbackRes.thumbnail,
    "https://scontent.cdninstagram.com/v/og_fallback.jpg?_nc_cat=1&oh=abc"
  );

  // 2. Preview API sanitizes legacy "https:" thumbnails while keeping valid URLs across pagination
  const env = createTestEnvironment();
  const client = await env.reportService.createClient({ name: "Thumb Client" });
  const report = await env.reportService.createReport(client.id, {
    title: "Thumb Preview Report",
    status: "Published",
  });

  await env.models.WorkEntry.create({
    clientId: new mongoose.Types.ObjectId(client.id),
    reportId: new mongoose.Types.ObjectId(report.id),
    postUrl: "https://www.instagram.com/p/EscapedStatic2/",
    normalizedUrl: "https://instagram.com/p/EscapedStatic2",
    platform: "Instagram",
    category: "Static Post",
    date: "2026-12-02",
    thumbnail: "https://scontent.cdninstagram.com/v/static_cover.jpg?a=1&b=2",
    status: "Published",
  });
  await env.models.WorkEntry.create({
    clientId: new mongoose.Types.ObjectId(client.id),
    reportId: new mongoose.Types.ObjectId(report.id),
    postUrl: "https://www.instagram.com/reel/EscapedReel1/",
    normalizedUrl: "https://instagram.com/reel/EscapedReel1",
    platform: "Instagram",
    category: "Reel",
    date: "2026-12-01",
    thumbnail: "https:",
    status: "Published",
  });

  const page1 = await env.reportService.getPublicReportByToken(report.publicToken, {
    page: 1,
    limit: 1,
  });
  const page2 = await env.reportService.getPublicReportByToken(report.publicToken, {
    page: 2,
    limit: 1,
  });
  assert.equal(page1.entries[0].thumbnail, "https://scontent.cdninstagram.com/v/static_cover.jpg?a=1&b=2");
  assert.equal(page2.entries[0].thumbnail, "");

  // 3. /api/media/thumbnail?postUrl=... resolves cover images, caches lookups, handles missing covers & blocks unsafe hosts
  let resolveCalls = 0;
  const app = createApp({
    reportService: env.reportService,
    importService: createImportService({}),
    mediaOptions: {
      resolvePostThumbnail: async (postUrl) => {
        resolveCalls += 1;
        if (postUrl.includes("EscapedReel1")) {
          return "https://scontent.cdninstagram.com/v/resolved_reel.jpg";
        }
        return "";
      },
      httpClient: {
        async get(url) {
          if (url.includes("resolved_reel.jpg")) {
            return {
              status: 200,
              headers: { "content-type": "image/jpeg" },
              data: Buffer.from("reel-jpeg-bytes"),
            };
          }
          return { status: 404, headers: { "content-type": "text/html" }, data: Buffer.from("") };
        },
      },
    },
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  try {
    const ok1 = await fetch(
      `${baseUrl}/media/thumbnail?postUrl=${encodeURIComponent(
        "https://www.instagram.com/reel/EscapedReel1/"
      )}`
    );
    assert.equal(ok1.status, 200);
    assert.equal(ok1.headers.get("content-type"), "image/jpeg");
    assert.equal(await ok1.text(), "reel-jpeg-bytes");

    const ok2 = await fetch(
      `${baseUrl}/media/thumbnail?postUrl=${encodeURIComponent(
        "https://www.instagram.com/reel/EscapedReel1/"
      )}`
    );
    assert.equal(ok2.status, 200);
    assert.equal(resolveCalls, 1, "Resolved post thumbnail URL should be cached");

    const missing = await fetch(
      `${baseUrl}/media/thumbnail?postUrl=${encodeURIComponent(
        "https://www.instagram.com/reel/NoCoverAvailable/"
      )}`
    );
    assert.equal(missing.status, 404);

    const blocked = await fetch(
      `${baseUrl}/media/thumbnail?postUrl=${encodeURIComponent("https://evil.example.com/post")}`
    );
    assert.equal(blocked.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Instagram Step 2 fallback recovers omitted comments/views, Facebook extracts i18n_share_count, and Super Admin metric overrides preserve originals everywhere", async () => {
  // 1. MetaApiService extraction fixes: Step 2 runs when comments or Reel views are missing
  const partialEmbedMeta = new MetaApiService({
    publicHttpClient: {
      async get(url) {
        if (url.includes("/p/StaticMissingComm/embed/captioned/")) {
          return {
            status: 200,
            data: `<html>
              <script>"username":"brand_ig","like_count":3</script>
              <img class="EmbeddedMediaImage" src="https://scontent.cdninstagram.com/v/cover.jpg" />
              <div class="Caption">Launch static creative</div>
            </html>`,
          };
        }
        if (url.includes("/p/StaticMissingComm/")) {
          return {
            status: 200,
            data: `<html>
              <meta property="og:description" content="3 likes, 0 comments - brand_ig on November 12, 2026: &quot;Launch static creative&quot;." />
            </html>`,
          };
        }
        if (url.includes("/reel/ReelPartial1/embed/captioned/")) {
          return {
            status: 200,
            data: `<html>
              <script>"username":"reel_ig","like_count":42,"comment_count":5</script>
              <img class="EmbeddedMediaImage" src="https://scontent.cdninstagram.com/v/reel.jpg" />
              <div class="Caption">Reel launch</div>
            </html>`,
          };
        }
        if (url.includes("/reel_ig/reels/")) {
          return {
            status: 200,
            data: `<html>
              <script type="application/json">{"xdt_api__v1__clips__user__connection_v2":{"edges":[{"node":{"media":{"code":"OtherGridReel","play_count":99999}}},{"node":{"media":{"code":"ReelPartial1","play_count":14200,"product_type":"clips"}}}],"page_info":{"has_next_page":false}}}</script>
            </html>`,
          };
        }
        if (url.includes("/reel/ReelPartial1/")) {
          return {
            status: 200,
            data: `<html>
              <script>"video_view_count":9800,"like_count":42,"comment_count":5</script>
            </html>`,
          };
        }
        if (url.includes("facebook.com/share/p/FbShareTest/")) {
          return {
            status: 200,
            data: `<html>
              <script>"reaction_count":{"count":110},"comment_count":{"total_count":14},"i18n_share_count":"27","owner":{"name":"Acme FB"}</script>
            </html>`,
          };
        }
        return { status: 404, data: "" };
      },
    },
  });

  const igStatic = await partialEmbedMeta.fetchInstagramPublic({
    postUrl: "https://www.instagram.com/p/StaticMissingComm/",
    inferredCategory: "Static Post",
  });
  assert.equal(igStatic.likes, 3);
  assert.equal(
    igStatic.comments,
    0,
    "Step 2 og:description must capture genuine 0 comments even when Step 1 returned likes"
  );
  assert.equal(igStatic.views, null);

  const igReel = await partialEmbedMeta.fetchInstagramPublic({
    postUrl: "https://www.instagram.com/reel/ReelPartial1/",
    inferredCategory: "Reel",
  });
  assert.equal(igReel.views, 14200);
  assert.equal(igReel.dataSource, "Instagram Reels Grid Live Data");
  assert.equal(igReel.likes, 42);
  assert.equal(igReel.comments, 5);

  const fbPost = await partialEmbedMeta.fetchFacebookPublic({
    postUrl: "https://www.facebook.com/share/p/FbShareTest/",
    inferredCategory: "Static Post",
  });
  assert.equal(fbPost.likes, 110);
  assert.equal(fbPost.comments, 14);
  assert.equal(fbPost.shares, 27);
  assert.equal(fbPost.views, null);

  // 2. Super Admin Metric Override API + original preservation + effective totals + public client report
  const env = createTestEnvironment();
  const client = await env.reportService.createClient({ name: "Metrics Client" });
  const report = await env.reportService.createReport(client.id, {
    title: "Metrics Verification Report",
    status: "Published",
  });

  const reelEntry = await env.models.WorkEntry.create({
    clientId: new mongoose.Types.ObjectId(client.id),
    reportId: new mongoose.Types.ObjectId(report.id),
    postUrl: "https://www.instagram.com/reel/ReelMetric1/",
    normalizedUrl: "https://instagram.com/reel/ReelMetric1",
    platform: "Instagram",
    category: "Reel",
    deliverable: "Instagram Reel #1",
    date: "2026-12-03",
    views: 1500,
    likes: 120,
    comments: 15,
    shares: null,
    metricStatus: "verified",
    status: "Published",
  });

  const staticEntry = await env.models.WorkEntry.create({
    clientId: new mongoose.Types.ObjectId(client.id),
    reportId: new mongoose.Types.ObjectId(report.id),
    postUrl: "https://www.facebook.com/share/p/FbStaticMetric1/",
    normalizedUrl: "https://facebook.com/share/p/FbStaticMetric1",
    platform: "Facebook",
    category: "Static Post",
    deliverable: "Facebook Static #1",
    date: "2026-12-02",
    views: null,
    likes: 80,
    comments: 10,
    shares: 5,
    metricStatus: "partial",
    status: "Published",
  });

  const app = createApp({
    reportService: env.reportService,
    importService: createImportService({}),
    authMiddleware: createTestLegacyAuthMiddleware(),
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  const patchUrl = `${baseUrl}/clients/${client.id}/reports/${report.id}/entries/${reelEntry._id}/metrics`;

  try {
    // Unauthorized / non-super-admin / preview token must be rejected with 403
    const noRoleRes = await fetch(patchUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ views: 5000 }),
    });
    assert.equal(noRoleRes.status, 403);

    const wrongRoleRes = await fetch(patchUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "viewer",
      },
      body: JSON.stringify({ views: 5000 }),
    });
    assert.equal(wrongRoleRes.status, 403);

    const previewTokenRes = await fetch(patchUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "super_admin",
        "x-preview-token": report.publicToken,
      },
      body: JSON.stringify({ views: 5000 }),
    });
    assert.equal(previewTokenRes.status, 403);

    // Invalid inputs must return 400
    const negRes = await fetch(patchUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "super_admin",
      },
      body: JSON.stringify({ views: -10 }),
    });
    assert.equal(negRes.status, 400);

    const floatRes = await fetch(patchUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "super_admin",
      },
      body: JSON.stringify({ likes: 12.5 }),
    });
    assert.equal(floatRes.status, 400);

    // Partial update: ONLY Views edited -> Likes, Comments, Shares stay untouched
    const editViewsRes = await fetch(patchUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "super_admin",
        "x-admin-actor": "qa_super_admin",
      },
      body: JSON.stringify({ views: 5000 }),
    });
    assert.equal(editViewsRes.status, 200);
    const editViewsJson = await editViewsRes.json();
    assert.equal(editViewsJson.entry.views, 5000);
    assert.equal(editViewsJson.entry.likes, 120);
    assert.equal(editViewsJson.entry.comments, 15);
    assert.equal(editViewsJson.entry.shares, null);
    assert.equal(editViewsJson.entry.originalMetrics.views, 1500);

    // Confirm raw DB WorkEntry original fields are completely intact
    const rawReelDoc = await env.models.WorkEntry.findById(reelEntry._id).lean();
    assert.equal(rawReelDoc.views, 1500);
    assert.equal(rawReelDoc.likes, 120);
    assert.equal(rawReelDoc.comments, 15);
    assert.equal(rawReelDoc.shares, null);
    assert.equal(rawReelDoc.metricOverrides.views, 5000);
    assert.equal(rawReelDoc.metricOverrides.likes, null);

    // Set Static Post shares=0 (must remain 0, not null) and Reel comments=0
    const editZeroRes = await fetch(patchUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "super_admin",
      },
      body: JSON.stringify({ comments: 0, shares: 9 }),
    });
    assert.equal(editZeroRes.status, 200);

    const staticPatchRes = await fetch(
      `${baseUrl}/clients/${client.id}/reports/${report.id}/entries/${staticEntry._id}/metrics`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "x-admin-role": "super_admin",
        },
        body: JSON.stringify({ likes: 300, shares: 0 }),
      }
    );
    assert.equal(staticPatchRes.status, 200);

    // Verify public client report & stats reflect effective metrics and hide admin metadata
    const pubRes = await fetch(`${baseUrl}/client-reports/${report.publicToken}`);
    assert.equal(pubRes.status, 200);
    const pubData = await pubRes.json();
    const pubReel = pubData.entries.find((e) => e.category === "Reel");
    const pubStatic = pubData.entries.find((e) => e.category === "Static Post");

    assert.equal(pubReel.views, 5000);
    assert.equal(pubReel.likes, 120);
    assert.equal(pubReel.comments, 0);
    assert.equal(pubReel.shares, 9);
    assert.equal(pubReel.metricOverrides, undefined);
    assert.equal(pubReel.originalMetrics, undefined);

    assert.equal(pubStatic.views, null);
    assert.equal(pubStatic.likes, 300);
    assert.equal(pubStatic.comments, 10);
    assert.equal(pubStatic.shares, 0);

    // Totals: views = 5000 + null = 5000, likes = 120 + 300 = 420, comments = 0 + 10 = 10, shares = 9 + 0 = 9
    assert.equal(pubData.stats.totalViews, 5000);
    assert.equal(pubData.stats.totalLikes, 420);
    assert.equal(pubData.stats.totalComments, 10);
    assert.equal(pubData.stats.totalShares, 9);

    // Admin CSV reflects effective metrics
    const adminCsvRes = await fetch(
      `${baseUrl}/clients/${client.id}/reports/${report.id}/entries/export`
    );
    const adminCsv = await adminCsvRes.text();
    assert.match(adminCsv, /Instagram Reel #1.*5000/);

    // Clear overrides on Reel -> restores original imported values (views=1500, comments=15, shares=null)
    const restoreRes = await fetch(patchUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "super_admin",
      },
      body: JSON.stringify({ views: null, comments: null, shares: null }),
    });
    assert.equal(restoreRes.status, 200);
    const restoredJson = await restoreRes.json();
    assert.equal(restoredJson.entry.views, 1500);
    assert.equal(restoredJson.entry.comments, 15);
    assert.equal(restoredJson.entry.shares, null);

    const pubAfterRestore = await (
      await fetch(`${baseUrl}/client-reports/${report.publicToken}`)
    ).json();
    assert.equal(pubAfterRestore.stats.totalViews, 1500);
    assert.equal(pubAfterRestore.stats.totalComments, 25);
    assert.equal(pubAfterRestore.stats.totalShares, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Regression: Instagram null-view caption digits (2019), Static/Carousel classification, FB Watch feed rejection, and FB target-scoped reactions/plays", async () => {
  const regressionMeta = new MetaApiService({
    publicHttpClient: {
      async get(url) {
        // 1. IG Reel with video_view_count:null and caption containing \u2019 (2019) and "10 likes" text
        if (url.includes("/reel/NullViews2019/embed/captioned/")) {
          return {
            status: 200,
            data: `<html>
              <script>{"video_duration":248.8,"video_view_count":null,"accessibility_caption":null,"edge_media_to_caption":{"edges":[{"node":{"text":"Jio Platforms\\u2019 debut got 500 likes in 10 comments"}}]},"edge_media_to_comment":{"count":0},"edge_liked_by":{"count":0},"product_type":"clips"}</script>
            </html>`,
          };
        }
        if (url.includes("/reel/NullViews2019/")) {
          return {
            status: 200,
            data: `<html><meta property="og:description" content="ka_22 on October 29, 2026: &quot;Jio Platforms&#x2019; debut got 500 likes&quot;." /></html>`,
          };
        }

        // 2. IG /p/ Carousel Static Post with child is_video:true AND canonical shell containing "video_duration"
        if (url.includes("/p/StaticCarousel1/embed/captioned/")) {
          return {
            status: 200,
            data: `<html>
              <script>{"__typename":"GraphSidecar","is_video":true,"edge_liked_by":{"count":120},"edge_media_to_comment":{"count":null},"edge_sidecar_to_children":{"edges":[{"node":{"is_video":true}}]}}</script>
              <img class="EmbeddedMediaImage" src="https://scontent.cdninstagram.com/v/car.jpg" />
            </html>`,
          };
        }
        if (url.includes("/p/StaticCarousel1/")) {
          return {
            status: 200,
            data: `<html>
              <script>{"video_duration":30,"product_type":"clips"}</script>
              <meta property="og:description" content="120 likes, 4 comments - pinkvilla on October 28, 2026: &quot;Check 999 likes in caption&quot;." />
            </html>`,
          };
        }

        // 3. Facebook Watch "Popular videos" generic shell for unavailable video ID
        if (url.includes("facebook.com/1010365735499696/videos/1374989681165656")) {
          return {
            status: 200,
            data: `<html>
              <title>Video</title>
              <script>"title":"Popular videos","play_count":36984588,"reaction_count":{"count":657192}</script>
            </html>`,
          };
        }

        // 4. Facebook Reel multi-node video_id (first has video_view_count:3, second has play_count:34) + Related videos reaction noise (count:7)
        if (url.includes("facebook.com/reel/991786516567039")) {
          return {
            status: 200,
            data: `<html>
              <meta property="og:url" content="https://www.facebook.com/reel/991786516567039/" />
              <meta property="og:title" content="Jio IPO | BrandFB" />
              <script>
                {"id":"991786516567039","video_view_count":3}
                {"i18n_reaction_count":"7","reaction_count":{"count":7},"viewer_actor":null,"comment_count_reduced":"0"}
                {"id":"991786516567039"},"video_view_count":3,"play_count":34,"is_play_count_supported":true,"id":"ZmVlZGJhY2s6OTkxNzg2"
                {"feedback":{"id":"ZmVlZGJhY2s6OTkxNzg2"},"i18n_reaction_count":"159","reaction_count":{"count":159,"is_empty":false},"total_comment_count":2}
              </script>
            </html>`,
          };
        }

        // 5. Facebook og:description prefix with abbreviated views + exact integer likes + noisy caption
        if (url.includes("facebook.com/BrandFB/posts/888777666")) {
          return {
            status: 200,
            data: `<html>
              <meta property="og:url" content="https://www.facebook.com/BrandFB/posts/888777666/" />
              <meta property="og:title" content="BrandFB Post | BrandFB" />
              <meta property="og:description" content="1.2K views, 45 likes, 6 comments, 2 shares - Win 9999 likes and 500 shares today!" />
            </html>`,
          };
        }

        return { status: 404, data: "" };
      },
    },
  });

  // Assert 1: null video_view_count stays null (never 2019 from \u2019 or 500 from caption)
  const nullReel = await regressionMeta.fetchInstagramPublic({
    postUrl: "https://www.instagram.com/reel/NullViews2019/",
    inferredCategory: "Reel",
  });
  assert.equal(nullReel.category, "Reel");
  assert.equal(nullReel.views, null, "Must never parse \\u2019 (2019) from caption when video_view_count is null");
  assert.equal(nullReel.likes, 0);
  assert.equal(nullReel.comments, 0);

  // Assert 2: /p/ Carousel Static Post keeps Static Post category & recovers comments from header only (not 999 from caption)
  const staticCarousel = await regressionMeta.fetchInstagramPublic({
    postUrl: "https://www.instagram.com/p/StaticCarousel1/",
    inferredCategory: "Static Post",
  });
  assert.equal(staticCarousel.category, "Static Post");
  assert.equal(staticCarousel.views, null);
  assert.equal(staticCarousel.likes, 120);
  assert.equal(staticCarousel.comments, 4);

  // Assert 3: Facebook Watch generic shell rejects with FB_POST_UNAVAILABLE
  await assert.rejects(
    () =>
      regressionMeta.fetchFacebookPublic({
        postUrl: "https://www.facebook.com/1010365735499696/videos/1374989681165656/",
        inferredCategory: "Reel",
      }),
    (err) => err.code === "FB_POST_UNAVAILABLE"
  );

  // Assert 4: Facebook Reel prefers play_count:34 over earlier video_view_count:3 node & main is_empty reaction_count:159 over Related count:7
  const fbScopedReel = await regressionMeta.fetchFacebookPublic({
    postUrl: "https://www.facebook.com/reel/991786516567039/",
    inferredCategory: "Reel",
  });
  assert.equal(fbScopedReel.views, 34);
  assert.equal(fbScopedReel.likes, 159);
  assert.equal(fbScopedReel.comments, 2);
  assert.equal(fbScopedReel.shares, null);

  // Assert 5: Facebook og:description header parses exact integers while ignoring 1.2K and caption noise
  const fbOgPost = await regressionMeta.fetchFacebookPublic({
    postUrl: "https://www.facebook.com/BrandFB/posts/888777666/",
    inferredCategory: "Static Post",
  });
  assert.equal(fbOgPost.views, null);
  assert.equal(fbOgPost.likes, 45);
  assert.equal(fbOgPost.comments, 6);
  assert.equal(fbOgPost.shares, 2);
});

test("Backfill safety rules: dry-run never writes DB, metricOverrides and identity fields are preserved, unavailable Watch records clear to null, failed fetches keep existing data, and effective totals update", async () => {
  const { runHistoricalMetricsBackfill } = await import(
    "../scripts/backfillJioIpoMetrics.mjs"
  );
  const env = createTestEnvironment();
  const { Client, Report, WorkEntry } = env.models;

  const client = await env.reportService.createClient({ name: "Backfill Client" });
  const report = await env.reportService.createReport(client.id, {
    title: "Backfill Safety Report",
    status: "Published",
  });

  const cid = new mongoose.Types.ObjectId(client.id);
  const rid = new mongoose.Types.ObjectId(report.id);

  // 1. FB "Popular videos" unavailable record -> Watch metrics cleared to null
  const popEntry = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.facebook.com/106031995050754/videos/990109157470423",
    normalizedUrl: "https://facebook.com/106031995050754/videos/990109157470423/",
    platform: "Facebook",
    category: "Reel",
    deliverable: "Popular videos",
    caption: "Popular videos",
    pagePostId: "990109157470423",
    date: "2026-12-02",
    views: 3558194,
    likes: 545890,
    comments: null,
    shares: null,
    status: "Published",
  });

  // 2. IG 2019 Reel WITH active manual metricOverrides.views = 5000 -> original resets to null, override (5000) stays intact!
  const ig2019WithOverride = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.instagram.com/reel/DfEgP5di4Lb/",
    normalizedUrl: "https://instagram.com/reel/DfEgP5di4Lb/",
    platform: "Instagram",
    category: "Reel",
    deliverable: "IG 2019 Reel",
    date: "2026-12-02",
    views: 2019,
    likes: 0,
    comments: 0,
    shares: null,
    metricOverrides: {
      views: 5000,
      likes: null,
      shares: null,
      comments: null,
      updatedAt: new Date(),
      updatedBy: "super_admin",
    },
    status: "Published",
  });

  // 3. IG 2019 Reel that now returns real video_view_count: 888 AND whose live fetch has no override
  const ig2019Exposed = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.instagram.com/reel/Exposed888/",
    normalizedUrl: "https://instagram.com/reel/Exposed888/",
    platform: "Instagram",
    category: "Reel",
    deliverable: "IG Exposed Reel",
    date: "2026-12-02",
    views: 2019,
    likes: 4,
    comments: 1,
    shares: null,
    status: "Published",
  });

  // 4. FB "Related videos" + likes: 7 -> real target play_count: 298, likes: 159, real caption
  const fbRel = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.facebook.com/791909800676074/videos/1684862273071990",
    normalizedUrl: "https://facebook.com/791909800676074/videos/1684862273071990/",
    platform: "Facebook",
    category: "Reel",
    deliverable: "Related videos",
    caption: "Related videos",
    pagePostId: "1684862273071990",
    date: "2026-12-02",
    views: 298,
    likes: 7,
    comments: 0,
    shares: null,
    status: "Published",
  });

  // 5. IG Static Post with comments: null -> recovers 12 comments while preserving Static Post + views: null
  const igStatic = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.instagram.com/p/StaticRecov1/",
    normalizedUrl: "https://instagram.com/p/StaticRecov1/",
    platform: "Instagram",
    category: "Static Post",
    deliverable: "IG Static Recov",
    date: "2026-12-02",
    views: null,
    likes: 25,
    comments: null,
    shares: null,
    status: "Published",
  });

  // 6. FB Reel with likes: 7 where live fetch fails with 429/transient -> must preserve existing values untouched!
  const fbTransientFail = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.facebook.com/791909800676074/videos/7777777777/",
    normalizedUrl: "https://facebook.com/791909800676074/videos/7777777777/",
    platform: "Facebook",
    category: "Reel",
    deliverable: "FB Restricted Reel",
    date: "2026-12-02",
    views: 400,
    likes: 7,
    comments: 2,
    shares: null,
    status: "Published",
  });

  const mockFetcher = {
    async fetchPostMetrics({ normalizedUrl }) {
      if (normalizedUrl.includes("990109157470423")) {
        const err = new Error("Watch shell unavailable");
        err.code = "FB_POST_UNAVAILABLE";
        err.retryable = false;
        throw err;
      }
      if (normalizedUrl.includes("DfEgP5di4Lb")) {
        return {
          category: "Reel",
          views: null,
          likes: 0,
          comments: 0,
          shares: null,
          caption: "Real IG caption",
          dataSource: "Instagram Public Live Data",
          metricStatus: "partial",
          metricDetails: {},
        };
      }
      if (normalizedUrl.includes("Exposed888")) {
        return {
          category: "Reel",
          views: 888,
          likes: 4,
          comments: 1,
          shares: null,
          caption: "Exposed reel",
          dataSource: "Instagram Public Live Data",
          metricStatus: "verified",
          metricDetails: {},
        };
      }
      if (normalizedUrl.includes("1684862273071990")) {
        return {
          category: "Reel",
          views: 298,
          likes: 159,
          comments: 0,
          shares: null,
          caption: "Actual Jio IPO caption",
          deliverable: "Actual Jio IPO caption",
          dataSource: "Facebook Public Live Data",
          metricStatus: "verified",
          metricDetails: {},
        };
      }
      if (normalizedUrl.includes("StaticRecov1")) {
        return {
          // Even if fetcher returned Reel or views: 55, backfill preserves Static Post & views: null
          category: "Reel",
          views: 55,
          likes: 25,
          comments: 12,
          shares: null,
          dataSource: "Instagram Public Live Data",
          metricStatus: "verified",
          metricDetails: {},
        };
      }
      if (normalizedUrl.includes("7777777777")) {
        const err = new Error("Rate limited");
        err.code = "HTTP_429";
        err.retryable = true;
        throw err;
      }
      throw new Error(`Unexpected URL: ${normalizedUrl}`);
    },
  };

  // A. DRY RUN must NEVER modify MongoDB records
  const drySummary = await runHistoricalMetricsBackfill({
    reportId: report.id,
    apply: false,
    concurrency: 2,
    models: { WorkEntry, Report },
    metaApiService: mockFetcher,
    logger: null,
  });

  assert.equal(drySummary.mode, "DRY_RUN");
  assert.equal(drySummary.totalsSummary.appliedWrites, 0);
  assert.equal(drySummary.totalsSummary.recordsToModify, 5);
  assert.equal(drySummary.totalsSummary.failedOrRestricted, 1);

  const popAfterDry = await WorkEntry.findById(popEntry._id).lean();
  assert.equal(popAfterDry.views, 3558194, "Dry-run must leave DB untouched");
  assert.equal(popAfterDry.likes, 545890, "Dry-run must leave DB untouched");

  // Effective totals before: 3558194 + 5000 (override!) + 2019 + 298 + 0 + 400 = 3,565,911
  assert.equal(drySummary.effectiveTotals.before.views, 3565911);
  // Expected after: 0 (cleared null) + 5000 (override kept!) + 888 + 298 + 0 + 400 = 6,586
  assert.equal(drySummary.effectiveTotals.expectedAfter.views, 6586);

  // B. APPLY applies corrections cleanly while preserving metricOverrides, identity fields, and failed entries
  const applySummary = await runHistoricalMetricsBackfill({
    reportId: report.id,
    apply: true,
    concurrency: 2,
    models: { WorkEntry, Report },
    metaApiService: mockFetcher,
    logger: null,
  });

  assert.equal(applySummary.mode, "APPLY");
  assert.equal(applySummary.totalsSummary.appliedWrites, 5);

  const countAll = await WorkEntry.countDocuments({ reportId: rid });
  assert.equal(countAll, 6, "No WorkEntry records deleted or duplicated");

  const popAfterApply = await WorkEntry.findById(popEntry._id).lean();
  assert.equal(popAfterApply.views, null);
  assert.equal(popAfterApply.likes, null);
  assert.equal(popAfterApply.caption, "");
  assert.equal(popAfterApply.metricStatus, "unavailable");

  const igOverAfter = await WorkEntry.findById(ig2019WithOverride._id).lean();
  assert.equal(igOverAfter.views, null, "Original 2019 views reset to null");
  assert.equal(igOverAfter.metricOverrides.views, 5000, "Manual override MUST remain intact");
  assert.equal(igOverAfter.postUrl, "https://www.instagram.com/reel/DfEgP5di4Lb/");
  assert.equal(igOverAfter.normalizedUrl, "https://instagram.com/reel/DfEgP5di4Lb/");

  const igExposedAfter = await WorkEntry.findById(ig2019Exposed._id).lean();
  assert.equal(igExposedAfter.views, 888);

  const fbRelAfter = await WorkEntry.findById(fbRel._id).lean();
  assert.equal(fbRelAfter.views, 298);
  assert.equal(fbRelAfter.likes, 159);
  assert.equal(fbRelAfter.caption, "Actual Jio IPO caption");

  const igStaticAfter = await WorkEntry.findById(igStatic._id).lean();
  assert.equal(igStaticAfter.category, "Static Post", "Category must never flip to Reel");
  assert.equal(igStaticAfter.views, null, "Static Post views must stay null");
  assert.equal(igStaticAfter.comments, 12);

  const fbFailAfter = await WorkEntry.findById(fbTransientFail._id).lean();
  assert.equal(fbFailAfter.views, 400, "Failed live extraction must preserve existing metrics");
  assert.equal(fbFailAfter.likes, 7);

  // C. Verify admin report totals, public client report totals, and CSV exports all reflect effective values
  const adminReport = await env.reportService.getReportById(client.id, report.id);
  assert.equal(adminReport.stats.totalViews, 6586);
  assert.equal(adminReport.stats.totalLikes, 195); // null + 0 + 4 + 159 + 25 + 7 = 195
  assert.equal(adminReport.stats.totalComments, 15); // null + 0 + 1 + 0 + 12 + 2 = 15

  const publicReport = await env.reportService.getPublicReportByToken(report.publicToken);
  assert.equal(publicReport.stats.totalViews, 6586);
  assert.equal(publicReport.stats.totalLikes, 195);
  assert.equal(publicReport.stats.totalComments, 15);

  const { csv } = await env.reportService.exportPublicReportCsv(report.publicToken);
  assert.match(csv, /IG 2019 Reel.*5000/);
});

test("Report-level aggregate metricOverrides (Edit Totals) persist separately, update admin & client summaries without touching WorkEntries, enforce Super Admin auth, and restore calculated totals", async () => {
  const { Report } = await import("../src/models/Report.js");
  const schemaCheck = new Report({
    clientId: new mongoose.Types.ObjectId(),
    title: "Schema Totals Check",
    periodStart: new Date("2026-12-01"),
    periodEnd: new Date("2026-12-31"),
    publicToken: "wr_tok_schema_check_1",
    metricOverrides: { totalViews: 100000, totalLikes: 0, updatedBy: "super_admin" },
  });
  assert.equal(schemaCheck.validateSync(), undefined);

  const env = createTestEnvironment();
  const { WorkEntry } = env.models;

  const client = await env.reportService.createClient({ name: "Totals Client" });
  const report = await env.reportService.createReport(client.id, {
    title: "Totals Override Report",
    status: "Published",
  });

  const cid = new mongoose.Types.ObjectId(client.id);
  const rid = new mongoose.Types.ObjectId(report.id);

  const entryA = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.instagram.com/reel/TotReel1/",
    normalizedUrl: "https://instagram.com/reel/TotReel1/",
    platform: "Instagram",
    category: "Reel",
    deliverable: "Tot Reel 1",
    date: "2026-12-03",
    views: 1000,
    likes: 100,
    comments: 10,
    shares: null,
    status: "Published",
  });

  const entryB = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.facebook.com/page/posts/222/",
    normalizedUrl: "https://facebook.com/page/posts/222/",
    platform: "Facebook",
    category: "Static Post",
    deliverable: "Tot FB 2",
    date: "2026-12-02",
    views: null,
    likes: 50,
    comments: 5,
    shares: 3,
    status: "Published",
  });

  const app = createApp({
    reportService: env.reportService,
    importService: createImportService({}),
    authMiddleware: createTestLegacyAuthMiddleware(),
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  const patchTotalsUrl = `${baseUrl}/clients/${client.id}/reports/${report.id}/totals`;

  try {
    // 1. Auth & validation checks
    const unauth = await fetch(patchTotalsUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ totalViews: 9999 }),
    });
    assert.equal(unauth.status, 403);

    const previewReq = await fetch(patchTotalsUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "super_admin",
        "x-preview-token": report.publicToken,
      },
      body: JSON.stringify({ totalViews: 9999 }),
    });
    assert.equal(previewReq.status, 403);

    const invalidNeg = await fetch(patchTotalsUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "super_admin",
      },
      body: JSON.stringify({ totalViews: -5 }),
    });
    assert.equal(invalidNeg.status, 400);

    // 2. Edit only totalViews -> totalLikes/totalComments/totalShares stay equal to calculated totals
    const editRes = await fetch(patchTotalsUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "super_admin",
        "x-admin-actor": "qa_super_admin",
      },
      body: JSON.stringify({ totalViews: 250000 }),
    });
    assert.equal(editRes.status, 200);
    const editJson = await editRes.json();

    assert.equal(editJson.report.stats.totalViews, 250000);
    assert.equal(editJson.report.calculatedStats.totalViews, 1000);
    assert.equal(editJson.report.stats.totalLikes, 150);
    assert.equal(editJson.report.stats.totalComments, 15);
    assert.equal(editJson.report.stats.totalShares, 3);
    assert.equal(editJson.report.metricOverrides.totalViews, 250000);
    assert.equal(editJson.report.metricOverrides.totalLikes, null);

    // Verify zero override works cleanly (totalComments: 0)
    const zeroRes = await fetch(patchTotalsUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "super_admin",
      },
      body: JSON.stringify({ totalComments: 0 }),
    });
    assert.equal(zeroRes.status, 200);

    // 3. Re-read admin report & public client report after refresh
    const adminReloaded = await (
      await fetch(`${baseUrl}/clients/${client.id}/reports/${report.id}`)
    ).json();
    assert.equal(adminReloaded.report.stats.totalViews, 250000);
    assert.equal(adminReloaded.report.stats.totalComments, 0);
    assert.equal(adminReloaded.report.calculatedStats.totalViews, 1000);
    assert.equal(adminReloaded.report.calculatedStats.totalComments, 15);

    const publicRes = await (
      await fetch(`${baseUrl}/client-reports/${report.publicToken}`)
    ).json();
    assert.equal(publicRes.stats.totalViews, 250000);
    assert.equal(publicRes.stats.totalLikes, 150);
    assert.equal(publicRes.stats.totalComments, 0);
    assert.equal(publicRes.stats.totalShares, 3);
    assert.equal(publicRes.report.metricOverrides, undefined);
    assert.equal(publicRes.report.calculatedStats, undefined);

    // 4. Individual WorkEntry records & CSV deliverable values remain completely untouched
    const rawA = await WorkEntry.findById(entryA._id).lean();
    const rawB = await WorkEntry.findById(entryB._id).lean();
    assert.equal(rawA.views, 1000);
    assert.equal(rawA.likes, 100);
    assert.equal(rawB.likes, 50);

    const pubCsv = await (
      await fetch(`${baseUrl}/client-reports/${report.publicToken}/export`)
    ).text();
    assert.match(pubCsv, /Tot Reel 1.*1000,100/);

    // 5. Restore Original resets calculated totals everywhere
    const restoreRes = await fetch(patchTotalsUrl, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-role": "super_admin",
      },
      body: JSON.stringify({ totalViews: null, totalComments: null }),
    });
    assert.equal(restoreRes.status, 200);
    const restoreJson = await restoreRes.json();
    assert.equal(restoreJson.report.stats.totalViews, 1000);
    assert.equal(restoreJson.report.stats.totalComments, 15);
    assert.equal(restoreJson.report.metricOverrides.totalViews, null);

    const pubAfterRestore = await (
      await fetch(`${baseUrl}/client-reports/${report.publicToken}`)
    ).json();
    assert.equal(pubAfterRestore.stats.totalViews, 1000);
    assert.equal(pubAfterRestore.stats.totalComments, 15);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("POST entry & batch refresh endpoints update live metrics cleanly, preserve WorkEntry and Report overrides, reject non-Super-Admin callers, and never overwrite valid metrics on failure", async () => {
  const { createReportService } = await import("../src/services/reportService.js");
  const { Client } = await import("../src/models/Client.js");
  const { Report } = await import("../src/models/Report.js");
  const { ClientPreviewToken } = await import("../src/models/ClientPreviewToken.js");

  const env = createTestEnvironment();
  const { WorkEntry } = env.models;

  const stubMetaApiService = {
    async fetchPostMetrics({ normalizedUrl, inferredCategory, pageName, pagePostId }) {
      const now = new Date("2026-12-03T12:00:00Z");
      if (normalizedUrl.includes("ReelGain")) {
        return {
          deliverable: "Refreshed IG Reel",
          caption: "Real reel caption",
          thumbnail: "https://cdn.example.com/reel_gain.jpg",
          category: "Reel",
          pagePostId: pagePostId || "ReelGain",
          page: "@creator_real",
          views: 12450,
          likes: 340,
          shares: null,
          comments: 18,
          metricStatus: "verified",
          metricDetails: {
            views: { status: "verified", reason: "" },
            likes: { status: "verified", reason: "" },
            shares: { status: "unavailable", reason: "Not shared publicly" },
            comments: { status: "verified", reason: "" },
          },
          dataSource: "Instagram Public Live Data",
          fetchedAt: now,
          lastUpdatedAt: now,
        };
      }
      if (normalizedUrl.includes("Reel2019")) {
        return {
          deliverable: "Embed Unavail Reel",
          caption: "Real embed null caption",
          thumbnail: "",
          category: "Reel",
          pagePostId: "Reel2019",
          page: "@creator_2019",
          views: null,
          likes: 95,
          shares: null,
          comments: 4,
          metricStatus: "partial",
          metricDetails: {
            views: { status: "unavailable", reason: "Video view count unavailable." },
            likes: { status: "verified", reason: "" },
            shares: { status: "unavailable", reason: "Not shared publicly" },
            comments: { status: "verified", reason: "" },
          },
          dataSource: "Instagram Public Live Data",
          fetchedAt: now,
          lastUpdatedAt: now,
        };
      }
      if (normalizedUrl.includes("ReelFailKeep")) {
        const err = new Error("Rate limited by upstream");
        err.code = "HTTP_429";
        throw err;
      }
      if (normalizedUrl.includes("StaticPost1")) {
        return {
          deliverable: "Static Carousel",
          caption: "Static caption updated",
          thumbnail: "",
          category: "Static Post",
          pagePostId: "StaticPost1",
          page: "@static_creator",
          views: null,
          likes: 210,
          shares: null,
          comments: 12,
          metricStatus: "verified",
          metricDetails: {
            views: { status: "not_applicable", reason: "Static post has no views." },
            likes: { status: "verified", reason: "" },
            shares: { status: "unavailable", reason: "Unavailable" },
            comments: { status: "verified", reason: "" },
          },
          dataSource: "Instagram Public Live Data",
          fetchedAt: now,
          lastUpdatedAt: now,
        };
      }
      if (normalizedUrl.includes("StaticVideoWithViews")) {
        return {
          deliverable: "Static Video With Views",
          caption: "Genuine static video views",
          thumbnail: "",
          category: "Static Post",
          pagePostId: "StaticVideoWithViews",
          page: "@static_video_creator",
          views: 520,
          likes: 40,
          shares: 2,
          comments: 3,
          metricStatus: "verified",
          metricDetails: {
            views: { status: "verified", reason: "" },
            likes: { status: "verified", reason: "" },
            shares: { status: "verified", reason: "" },
            comments: { status: "verified", reason: "" },
          },
          dataSource: "Facebook Public Live Data",
          fetchedAt: now,
          lastUpdatedAt: now,
        };
      }
      const bulkNumMatch = normalizedUrl.match(/BulkReel(\d+)/);
      return {
        deliverable: "Default",
        caption: "",
        thumbnail: "",
        category: inferredCategory,
        pagePostId: pagePostId || "def",
        page: pageName || "@creator",
        views: bulkNumMatch ? 1000 + Number(bulkNumMatch[1]) : 100,
        likes: 999,
        shares: null,
        comments: 99,
        metricStatus: "verified",
        metricDetails: {
          views: { status: "verified", reason: "" },
        },
        dataSource: normalizedUrl.includes("facebook.com")
          ? "Facebook Public Live Data"
          : "Instagram Public Live Data",
        fetchedAt: now,
        lastUpdatedAt: now,
      };
    },
  };

  const refreshSvc = createReportService({
    Client: env.models.Client || Client,
    Report: env.models.Report || Report,
    ClientPreviewToken: env.models.ClientPreviewToken || ClientPreviewToken,
    WorkEntry,
    metaApiService: stubMetaApiService,
  });

  const client = await refreshSvc.createClient(
    { name: "Refresh Client" },
    { organizationId: "6b124b0aed5d560d18420001" }
  );
  const report = await refreshSvc.createReport(client.id, {
    title: "Refresh Verification Report",
    status: "Published",
  });
  await refreshSvc.updateReportTotals(
    client.id,
    report.id,
    { totalViews: 777777 },
    { role: "super_admin" }
  );

  const cid = new mongoose.Types.ObjectId(client.id);
  const rid = new mongoose.Types.ObjectId(report.id);

  const entryGain = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.instagram.com/reel/ReelGain/",
    normalizedUrl: "https://instagram.com/reel/ReelGain/",
    platform: "Instagram",
    category: "Reel",
    deliverable: "Instagram Reel (ReelGain)",
    date: "2026-12-03",
    views: null,
    likes: 300,
    comments: 10,
    shares: null,
    metricOverrides: { views: null, likes: 555, comments: null, shares: null, updatedBy: "super_admin" },
    status: "Published",
  });

  const entry2019 = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.instagram.com/reel/Reel2019/",
    normalizedUrl: "https://instagram.com/reel/Reel2019/",
    platform: "Instagram",
    category: "Reel",
    deliverable: "Old 2019 Bug Reel",
    date: "2026-12-02",
    views: 2019,
    likes: 90,
    comments: 3,
    shares: null,
    status: "Published",
  });

  const entryFail = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.instagram.com/reel/ReelFailKeep/",
    normalizedUrl: "https://instagram.com/reel/ReelFailKeep/",
    platform: "Instagram",
    category: "Reel",
    deliverable: "Healthy Reel",
    date: "2026-12-01",
    views: 4200,
    likes: 88,
    comments: 6,
    shares: null,
    status: "Published",
  });

  const entryStatic = await WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.instagram.com/p/StaticPost1/",
    normalizedUrl: "https://instagram.com/p/StaticPost1/",
    platform: "Instagram",
    category: "Static Post",
    deliverable: "Static Post",
    date: "2026-12-01",
    views: null,
    likes: 150,
    comments: 8,
    shares: null,
    status: "Published",
  });

  const app = createApp({
    reportService: refreshSvc,
    importService: createImportService({}),
    authMiddleware: createTestLegacyAuthMiddleware(),
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  const entriesBase = `${baseUrl}/clients/${client.id}/reports/${report.id}/entries`;

  try {
    // 1. Auth enforcement
    const unauthOne = await fetch(`${entriesBase}/${entryGain._id}/refresh`, {
      method: "POST",
    });
    assert.equal(unauthOne.status, 403);

    const unauthBatch = await fetch(`${entriesBase}/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: 5 }),
    });
    assert.equal(unauthBatch.status, 403);

    // 2. Single entry refresh populates views, preserves Likes, Comments, entry override & report override
    const resGain = await fetch(`${entriesBase}/${entryGain._id}/refresh`, {
      method: "POST",
      headers: { "x-admin-role": "super_admin" },
    });
    assert.equal(resGain.status, 200);
    const jsonGain = await resGain.json();
    assert.equal(jsonGain.refreshed, true);
    assert.equal(jsonGain.entry.views, 12450);
    assert.equal(jsonGain.entry.originalMetrics.likes, 300); // Stored Likes NEVER overwritten!
    assert.equal(jsonGain.entry.originalMetrics.comments, 10); // Stored Comments NEVER overwritten!
    assert.equal(jsonGain.entry.likes, 555); // WorkEntry metricOverride preserved!
    assert.equal(jsonGain.entry.dataSource, "Instagram Public Live Data");
    assert.ok(jsonGain.entry.fetchedAt);
    assert.equal(jsonGain.report.metricOverrides.totalViews, 777777); // Report override preserved!

    // 3. Failed refresh preserves existing valid Views, Likes, and Comments cleanly
    const resFail = await fetch(`${entriesBase}/${entryFail._id}/refresh`, {
      method: "POST",
      headers: { "x-admin-role": "super_admin" },
    });
    assert.equal(resFail.status, 200);
    const jsonFail = await resFail.json();
    assert.equal(jsonFail.refreshed, false);
    assert.equal(jsonFail.errorCode, "HTTP_429");
    assert.equal(jsonFail.entry.views, 4200);
    assert.equal(jsonFail.entry.likes, 88);
    assert.equal(jsonFail.entry.comments, 6);

    // 4. Static Post keeps views: null when platform doesn't expose them, and never overwrites Likes/Comments;
    //    Static Post with genuine platform view count shows it cleanly
    const resStatic = await fetch(`${entriesBase}/${entryStatic._id}/refresh`, {
      method: "POST",
      headers: { "x-admin-role": "super_admin" },
    });
    assert.equal(resStatic.status, 200);
    const jsonStatic = await resStatic.json();
    assert.equal(jsonStatic.refreshed, true);
    assert.equal(jsonStatic.entry.views, null);
    assert.equal(jsonStatic.entry.likes, 150);
    assert.equal(jsonStatic.entry.comments, 8);
    assert.equal(jsonStatic.entry.metricDetails.views.status, "not_applicable");

    const entryStaticVideo = await WorkEntry.create({
      clientId: cid,
      reportId: rid,
      postUrl: "https://www.facebook.com/page/posts/StaticVideoWithViews/",
      normalizedUrl: "https://facebook.com/page/posts/StaticVideoWithViews/",
      platform: "Facebook",
      category: "Static Post",
      deliverable: "Static Video Post",
      date: "2026-12-01",
      views: null,
      likes: 25,
      comments: 2,
      shares: 1,
      status: "Published",
    });
    const resStaticVid = await fetch(`${entriesBase}/${entryStaticVideo._id}/refresh`, {
      method: "POST",
      headers: { "x-admin-role": "super_admin" },
    });
    assert.equal(resStaticVid.status, 200);
    const jsonStaticVid = await resStaticVid.json();
    assert.equal(jsonStaticVid.entry.views, 520);
    assert.equal(jsonStaticVid.entry.likes, 25); // Unchanged!
    assert.equal(jsonStaticVid.entry.comments, 2); // Unchanged!

    // 5. Cursor-paginated batch refresh processes ALL > 50 eligible entries across chunks without stopping early
    const bulkReels = [];
    for (let i = 1; i <= 52; i += 1) {
      bulkReels.push({
        clientId: cid,
        reportId: rid,
        postUrl: `https://www.facebook.com/reel/BulkReel${i}/`,
        normalizedUrl: `https://facebook.com/reel/BulkReel${i}/`,
        platform: "Facebook",
        category: "Reel",
        deliverable: `Bulk FB Reel ${i}`,
        date: "2026-12-01",
        views: null,
        likes: 10 + i,
        comments: 1 + (i % 5),
        shares: null,
        status: "Published",
      });
    }
    await WorkEntry.insertMany(bulkReels);

    // Total Reels in report = 3 original (Gain, 2019, FailKeep) + 52 bulk = 55 Reels
    let afterId = null;
    let hasMore = true;
    let chunkCount = 0;
    let totalProcessed = 0;
    let totalUpdated = 0;
    let totalUnavailable = 0;
    let totalFailed = 0;
    while (hasMore) {
      chunkCount += 1;
      const resBatch = await fetch(`${entriesBase}/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-admin-role": "super_admin",
        },
        body: JSON.stringify({ category: "Reel", limit: 25, afterId }),
      });
      assert.equal(resBatch.status, 200);
      const jsonBatch = await resBatch.json();
      assert.equal(jsonBatch.totalEligible, 55);
      assert.equal(jsonBatch.report.metricOverrides.totalViews, 777777);
      totalProcessed += jsonBatch.processed;
      totalUpdated += jsonBatch.updatedCount;
      totalUnavailable += jsonBatch.unavailableCount;
      totalFailed += jsonBatch.failedCount;
      hasMore = jsonBatch.hasMore;
      afterId = jsonBatch.nextAfterId;
      assert.ok(chunkCount <= 5, "Batch pagination must terminate cleanly");
    }

    assert.equal(chunkCount, 3); // 25 + 25 + 5
    assert.equal(totalProcessed, 55);
    assert.equal(totalUpdated, 53); // Gain + FailKeep (preserved 4200 -> counted failed) wait: Gain + 52 BulkReels = 53
    assert.equal(totalUnavailable, 1); // Reel2019 cleared leaked 2019 -> null
    assert.equal(totalFailed, 1); // ReelFailKeep

    const refreshed2019 = await WorkEntry.findById(entry2019._id).lean();
    assert.equal(refreshed2019.views, null);
    assert.equal(refreshed2019.likes, 90); // Preserved!
    assert.equal(refreshed2019.comments, 3); // Preserved!

    const lastBulk = await WorkEntry.findOne({ normalizedUrl: "https://facebook.com/reel/BulkReel52/" }).lean();
    assert.equal(lastBulk.views, 1052);
    assert.equal(lastBulk.likes, 62); // 10 + 52 preserved!
    assert.equal(lastBulk.comments, 3); // 1 + (52 % 5) preserved!
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Firebase Auth middleware protects internal and Super Admin APIs with strict 401/403 enforcement, keeps public share links open, and prevents client role escalation", async () => {
  const { resolveFirebaseProjectId, verifyFirebaseIdToken } = await import(
    "../src/config/firebaseAdmin.js"
  );
  // Real Firebase Admin config reuses existing VITE_FIREBASE_PROJECT_ID and rejects forged tokens cryptographically
  assert.ok(resolveFirebaseProjectId(), "Firebase project ID should resolve from existing env");
  await assert.rejects(
    () => verifyFirebaseIdToken("forged.invalid.jwt"),
    (err) => Boolean(err?.code)
  );

  const env = createTestEnvironment();
  const sharedOrgId = new mongoose.Types.ObjectId();
  await env.models.User.create({
    uid: "uid-claim-admin",
    email: "claimadmin@example.com",
    name: "Claim Admin",
    role: "super_admin",
    organizationId: sharedOrgId,
    organizationName: "Shared Test Org",
    organizationRole: "owner",
    inviteStatus: "active",
    emailVerified: true,
  });
  const client = await env.reportService.createClient(
    { name: "Auth Security Client" },
    { organizationId: String(sharedOrgId) }
  );
  const report = await env.reportService.createReport(
    client.id,
    {
      title: "Protected Report",
      status: "Published",
    },
    { organizationId: String(sharedOrgId) }
  );
  const entry = await env.models.WorkEntry.create({
    clientId: new mongoose.Types.ObjectId(client.id),
    reportId: new mongoose.Types.ObjectId(report.id),
    postUrl: "https://www.instagram.com/reel/AuthReel1/",
    normalizedUrl: "https://instagram.com/reel/AuthReel1/",
    platform: "Instagram",
    category: "Reel",
    deliverable: "Auth Reel",
    date: "2026-12-03",
    views: 500,
    likes: 20,
    comments: 2,
    shares: null,
    status: "Published",
  });

  const tokenDirectory = {
    "tok-new-user": {
      uid: "uid-new-user",
      email: "newuser@example.com",
      email_verified: false,
      name: "New User",
      firebase: { sign_in_provider: "password" },
    },
    "tok-google-user": {
      uid: "uid-google-user",
      email: "googleuser@example.com",
      email_verified: true,
      name: "Google Member",
      picture: "https://lh3.googleusercontent.com/a/avatar",
      firebase: { sign_in_provider: "google.com" },
    },
    "tok-spoof-unverified-admin": {
      uid: "uid-attacker-unverified",
      email: "boss@company.com",
      email_verified: false, // Unverified signup must NEVER match SUPER_ADMIN_EMAILS allowlist!
      name: "Unverified Attacker",
      firebase: { sign_in_provider: "password" },
    },
    "tok-verified-super-admin": {
      uid: "uid-super-admin",
      email: "boss@company.com",
      email_verified: true,
      name: "Verified Super Admin",
      firebase: { sign_in_provider: "google.com" },
    },
    "tok-claim-super-admin": {
      uid: "uid-claim-admin",
      email: "claimadmin@example.com",
      email_verified: true,
      role: "super_admin",
      firebase: { sign_in_provider: "password" },
    },
  };

  const app = createApp({
    reportService: env.reportService,
    importService: env.importService,
    UserModel: env.models.User,
    superAdminEmails: ["boss@company.com"],
    verifyIdToken: async (token) => {
      if (token === "tok-expired") {
        const err = new Error("Firebase ID token has expired.");
        err.code = "auth/id-token-expired";
        throw err;
      }
      if (!tokenDirectory[token]) {
        const err = new Error("Invalid ID token.");
        err.code = "auth/argument-error";
        throw err;
      }
      return tokenDirectory[token];
    },
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  try {
    // 1. Public share links & health stay accessible without Authorization header
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);

    const publicReportRes = await fetch(`${baseUrl}/client-reports/${report.publicToken}`);
    assert.equal(publicReportRes.status, 200);
    const publicJson = await publicReportRes.json();
    assert.equal(publicJson.entries.length, 1);

    const publicCsvRes = await fetch(`${baseUrl}/client-reports/${report.publicToken}/export`);
    assert.equal(publicCsvRes.status, 200);

    // 2. All internal protected APIs reject missing, invalid, and expired tokens with 401
    for (const [method, endpoint] of [
      ["GET", `${baseUrl}/auth/me`],
      ["GET", `${baseUrl}/clients`],
      ["POST", `${baseUrl}/clients`],
      ["GET", `${baseUrl}/clients/${client.id}/reports`],
      ["GET", `${baseUrl}/clients/${client.id}/reports/${report.id}/entries`],
      ["GET", `${baseUrl}/clients/${client.id}/reports/${report.id}/imports`],
      ["PATCH", `${baseUrl}/clients/${client.id}/reports/${report.id}/totals`],
    ]) {
      const missingRes = await fetch(endpoint, { method });
      assert.equal(missingRes.status, 401, `Expected 401 for missing token on ${endpoint}`);

      const invalidRes = await fetch(endpoint, {
        method,
        headers: { Authorization: "Bearer garbage-token" },
      });
      assert.equal(invalidRes.status, 401, `Expected 401 for invalid token on ${endpoint}`);

      const expiredRes = await fetch(endpoint, {
        method,
        headers: { Authorization: "Bearer tok-expired" },
      });
      assert.equal(expiredRes.status, 401, `Expected 401 for expired token on ${endpoint}`);
      const expJson = await expiredRes.json();
      assert.equal(expJson.code, "AUTH_TOKEN_EXPIRED");
    }

    // 3. Preview token header cannot access internal APIs (403)
    const previewInternalRes = await fetch(`${baseUrl}/clients`, {
      headers: {
        Authorization: "Bearer tok-verified-super-admin",
        "x-preview-token": report.publicToken,
      },
    });
    assert.equal(previewInternalRes.status, 403);

    // 4. Newly signed-up email/password user gets role: "user", cannot escalate via payload or headers,
    //    can read internal routes, and gets 403 on Super Admin APIs
    const syncHackRes = await fetch(`${baseUrl}/auth/sync-profile`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok-new-user",
        "x-admin-role": "super_admin",
      },
      body: JSON.stringify({
        name: "Updated Name",
        role: "super_admin",
        uid: "uid-super-admin",
        email: "boss@company.com",
      }),
    });
    assert.equal(syncHackRes.status, 200);
    const syncHackJson = await syncHackRes.json();
    assert.equal(syncHackJson.user.uid, "uid-new-user");
    assert.equal(syncHackJson.user.role, "user");
    assert.equal(syncHackJson.user.name, "Updated Name");

    const userClientsRes = await fetch(`${baseUrl}/clients`, {
      headers: { Authorization: "Bearer tok-new-user" },
    });
    assert.equal(userClientsRes.status, 200);

    // Attempted Super Admin calls with spoofed headers MUST return 403!
    const spoofTotals = await fetch(
      `${baseUrl}/clients/${client.id}/reports/${report.id}/totals`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok-new-user",
          "x-admin-role": "super_admin",
        },
        body: JSON.stringify({ totalViews: 999 }),
      }
    );
    assert.equal(spoofTotals.status, 403);

    const spoofEntryMetrics = await fetch(
      `${baseUrl}/clients/${client.id}/reports/${report.id}/entries/${entry._id}/metrics`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok-google-user",
          "x-admin-role": "super_admin",
        },
        body: JSON.stringify({ views: 999 }),
      }
    );
    assert.equal(spoofEntryMetrics.status, 403);

    const spoofRefresh = await fetch(
      `${baseUrl}/clients/${client.id}/reports/${report.id}/entries/refresh`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok-google-user",
        },
        body: JSON.stringify({ limit: 5 }),
      }
    );
    assert.equal(spoofRefresh.status, 403);

    // 5. Unverified email matching SUPER_ADMIN_EMAILS must NOT be promoted
    const unverifiedRes = await fetch(`${baseUrl}/auth/me`, {
      headers: { Authorization: "Bearer tok-spoof-unverified-admin" },
    });
    assert.equal(unverifiedRes.status, 200);
    assert.equal((await unverifiedRes.json()).user.role, "user");

    // 6. Verified Super Admin (verified email allowlist OR Firebase custom claim) succeeds cleanly
    const adminMeRes = await fetch(`${baseUrl}/auth/me`, {
      headers: { Authorization: "Bearer tok-verified-super-admin" },
    });
    assert.equal(adminMeRes.status, 200);
    assert.equal((await adminMeRes.json()).user.role, "super_admin");

    const adminTotalsRes = await fetch(
      `${baseUrl}/clients/${client.id}/reports/${report.id}/totals`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok-claim-super-admin",
        },
        body: JSON.stringify({ totalViews: 123456 }),
      }
    );
    assert.equal(adminTotalsRes.status, 200);
    const adminTotalsJson = await adminTotalsRes.json();
    assert.equal(adminTotalsJson.report.stats.totalViews, 123456);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Instagram Reels Grid extractor matches exact shortcodes, rejects embed video_view_count substitution, handles K/M abbreviations, duplicate Reels, private/inaccessible profiles, and login-gated grids while preserving Likes/Comments/overrides", async () => {
  const {
    InstagramGridService,
    parseDisplayViewCount,
    extractGridItemsFromJsonString,
    matchInstagramGridReelByShortcode,
  } = await import("../src/services/instagramGridService.js");
  const { createReportService } = await import("../src/services/reportService.js");

  // 1. Abbreviated vs exact view count parser
  assert.deepEqual(parseDisplayViewCount("392"), {
    views: 392,
    precision: "exact",
    rawText: "392",
    note: "",
  });
  assert.deepEqual(parseDisplayViewCount("1,456"), {
    views: 1456,
    precision: "exact",
    rawText: "1,456",
    note: "",
  });
  const abbrK = parseDisplayViewCount("26.5K");
  assert.equal(abbrK.views, 26500);
  assert.equal(abbrK.precision, "abbreviated");
  assert.equal(abbrK.rawText, "26.5K");
  assert.match(abbrK.note, /abbreviated/i);

  const abbrM = parseDisplayViewCount("1.2M");
  assert.equal(abbrM.views, 1200000);
  assert.equal(abbrM.precision, "abbreviated");

  // 2. Exact structural JSON matching binds play_count strictly to its own code (never grid index)
  const jsonPayload = JSON.stringify({
    data: {
      xdt_api__v1__clips__user__connection_v2: {
        edges: [
          { node: { media: { code: "GridFirst99", play_count: 99999, product_type: "clips" } } },
          { node: { media: { code: "DfEgFZ4B7LN", play_count: 392, product_type: "clips" } } },
        ],
        page_info: { has_next_page: false, end_cursor: null },
      },
    },
  });
  const parsedGrid = extractGridItemsFromJsonString(jsonPayload);
  assert.equal(matchInstagramGridReelByShortcode(parsedGrid.entries, "DfEgFZ4B7LN")?.views, 392);
  assert.equal(matchInstagramGridReelByShortcode(parsedGrid.entries, "MissingCode99"), null);

  // 3. Creator Grid fetching: duplicate caching, private/unavailable profiles, and login-gated cutoff
  let creatorAFetches = 0;
  const gridSvc = new InstagramGridService({
    httpClient: {
      async get(url) {
        if (url.includes("/creator_a/reels/")) {
          creatorAFetches += 1;
          return {
            status: 200,
            data: `<html><script type="application/json">${JSON.stringify({
              xdt_api__v1__clips__user__connection_v2: {
                edges: [
                  { node: { media: { code: "Other1", play_count: 50, product_type: "clips" } } },
                  { node: { media: { code: "DfEgFZ4B7LN", play_count: 392, product_type: "clips" } } },
                ],
                page_info: { has_next_page: false, end_cursor: null },
              },
            })}</script></html>`,
          };
        }
        if (url.includes("/private_user/reels/")) {
          return { status: 200, data: '<html>{"is_private":true}</html>' };
        }
        if (url.includes("/missing_user/reels/")) {
          const err = new Error("Not found");
          err.response = { status: 404 };
          throw err;
        }
        if (url.includes("/gated_user/reels/")) {
          return {
            status: 200,
            data: `<html><script type="application/json">${JSON.stringify({
              xdt_api__v1__clips__user__connection_v2: {
                edges: [
                  { node: { media: { code: "NewestOnly1", play_count: 8888, product_type: "clips" } } },
                ],
                page_info: { has_next_page: true, end_cursor: "CUR_1" },
              },
            })}</script></html>`,
          };
        }
        return { status: 404, data: "" };
      },
    },
    browserGridLoader: async (username, { initialEntries }) => {
      if (username === "gated_user") {
        return {
          status: "login_gated",
          entries: initialEntries,
          loginGated: true,
          reachedEnd: false,
          sourceUrl: "https://www.instagram.com/gated_user/reels/",
          reason: 'Instagram login gate ("See more posts") reached after 1 Reels.',
        };
      }
      return {
        status: "ok",
        entries: initialEntries,
        loginGated: false,
        reachedEnd: true,
        sourceUrl: `https://www.instagram.com/${username}/reels/`,
        reason: "",
      };
    },
  });

  // Duplicate Reels referencing the same creator/shortcode hit grid once via cache
  const g1 = await gridSvc.getReelGridViews({ username: "@creator_a", shortcode: "DfEgFZ4B7LN" });
  const g2 = await gridSvc.getReelGridViews({ username: "creator_a", shortcode: "DfEgFZ4B7LN" });
  assert.equal(g1.matched, true);
  assert.equal(g1.views, 392);
  assert.equal(g2.views, 392);
  assert.equal(creatorAFetches, 1, "Creator grid should be cached across duplicate Reels");

  // Missing Reel on accessible non-truncated grid
  const gMissing = await gridSvc.getReelGridViews({ username: "creator_a", shortcode: "DoesNotExist" });
  assert.equal(gMissing.matched, false);
  assert.equal(gMissing.views, null);
  assert.equal(gMissing.errorCode, "IG_GRID_REEL_NOT_FOUND");

  // Private profile
  const gPrivate = await gridSvc.getReelGridViews({ username: "private_user", shortcode: "AnyReel1" });
  assert.equal(gPrivate.matched, false);
  assert.equal(gPrivate.errorCode, "IG_PROFILE_PRIVATE");

  // Unavailable/404 profile
  const gUnavail = await gridSvc.getReelGridViews({ username: "missing_user", shortcode: "AnyReel2" });
  assert.equal(gUnavail.matched, false);
  assert.equal(gUnavail.errorCode, "IG_PROFILE_UNAVAILABLE");

  // Login-gated grid stops cleanly & refuses to assign NewestOnly1's 8888 to OlderReel99!
  const gGated = await gridSvc.getReelGridViews({ username: "gated_user", shortcode: "OlderReel99" });
  assert.equal(gGated.matched, false);
  assert.equal(gGated.views, null);
  assert.equal(gGated.errorCode, "IG_GRID_LOGIN_GATED");

  // 4. End-to-end MetaApiService + ReportService integration:
  //    Uses Grid Views (392) over embed video_view_count (76), never assigns Grid Views to Static Posts,
  //    retains existing valid DB Views on login-gated Reel, and never overwrites Likes/Comments/URLs/captions
  const metaSvc = new MetaApiService({
    instagramGridService: gridSvc,
    publicHttpClient: {
      async get(url) {
        if (url.includes("/reel/DfEgFZ4B7LN/embed/captioned/")) {
          return {
            status: 200,
            data: '<script>{"username":"creator_a","video_view_count":76,"edge_liked_by":{"count":2},"edge_media_to_comment":{"count":0},"product_type":"clips"}</script>',
          };
        }
        if (url.includes("/reel/OlderReel99/embed/captioned/")) {
          return {
            status: 200,
            data: '<script>{"username":"gated_user","video_view_count":45869,"edge_liked_by":{"count":3398},"edge_media_to_comment":{"count":21},"product_type":"clips"}</script>',
          };
        }
        if (url.includes("/p/StaticCar1/embed/captioned/")) {
          return {
            status: 200,
            data: '<script>{"__typename":"GraphSidecar","username":"creator_a","edge_liked_by":{"count":55},"edge_media_to_comment":{"count":4}}</script>',
          };
        }
        return { status: 404, data: "" };
      },
    },
  });

  const env = createTestEnvironment();
  const svc = createReportService({ ...env.models, metaApiService: metaSvc });
  const client = await svc.createClient({ name: "IG Grid Client" });
  const report = await svc.createReport(client.id, { title: "IG Grid Report", status: "Published" });
  const cid = new mongoose.Types.ObjectId(client.id);
  const rid = new mongoose.Types.ObjectId(report.id);

  const rowGridMatched = await env.models.WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.instagram.com/reel/DfEgFZ4B7LN/",
    normalizedUrl: "https://instagram.com/reel/DfEgFZ4B7LN/",
    platform: "Instagram",
    category: "Reel",
    deliverable: "Keep Deliverable",
    caption: "Keep Original Caption",
    date: "2026-10-29",
    views: 76,
    likes: 2,
    comments: 0,
    shares: null,
    status: "Published",
  });

  const rowGated = await env.models.WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.instagram.com/reel/OlderReel99/",
    normalizedUrl: "https://instagram.com/reel/OlderReel99/",
    platform: "Instagram",
    category: "Reel",
    deliverable: "Gated Reel",
    caption: "Gated Caption",
    date: "2026-10-28",
    views: 45868,
    likes: 3398,
    comments: 21,
    shares: null,
    status: "Published",
  });

  const rowStatic = await env.models.WorkEntry.create({
    clientId: cid,
    reportId: rid,
    postUrl: "https://www.instagram.com/p/StaticCar1/",
    normalizedUrl: "https://instagram.com/p/StaticCar1/",
    platform: "Instagram",
    category: "Static Post",
    deliverable: "Static Carousel",
    date: "2026-10-28",
    views: null,
    likes: 55,
    comments: 4,
    shares: null,
    status: "Published",
  });

  const refMatched = await svc.refreshWorkEntryMetrics(client.id, report.id, String(rowGridMatched._id));
  assert.equal(refMatched.entry.views, 392, "Must update Views to Reels Grid count (392), not embed (76)");
  assert.equal(refMatched.entry.dataSource, "Instagram Reels Grid Live Data");
  assert.equal(refMatched.entry.likes, 2);
  assert.equal(refMatched.entry.comments, 0);
  assert.equal(refMatched.entry.caption, "Keep Original Caption");

  // Login-gated Reel retains existing 45868 and marks views unavailable for verification
  const refGated = await svc.refreshWorkEntryMetrics(client.id, report.id, String(rowGated._id));
  assert.equal(refGated.entry.views, 45868, "Must retain existing valid Views when grid is login-gated");
  assert.equal(refGated.entry.metricDetails.views.status, "unavailable");
  assert.match(refGated.entry.metricDetails.views.reason, /login/i);
  assert.equal(refGated.entry.likes, 3398);
  assert.equal(refGated.entry.comments, 21);

  // Static post stays views: null / not_applicable
  const refStatic = await svc.refreshWorkEntryMetrics(client.id, report.id, String(rowStatic._id));
  assert.equal(refStatic.entry.views, null);
  assert.equal(refStatic.entry.metricDetails.views.status, "not_applicable");
});

test("Production CORS handles preflight OPTIONS, /api/auth/me, error responses, and origin allowlist strictly", async () => {
  const env = createTestEnvironment();
  const prodOrigin = "https://work-reports-three.vercel.app";
  const unapprovedOrigin = "https://unapproved.example.com";
  const lookalikeOrigin = "https://work-reports-three.vercel.app.evil.com";

  const validTokenUser = {
    uid: "uid-cors-user",
    email: "corsuser@example.com",
    email_verified: true,
    name: "CORS Verified User",
    firebase: { sign_in_provider: "google.com" },
  };

  const prodApp = createApp({
    nodeEnv: "production",
    clientUrl: "https://work-reports-three.vercel.app/",
    corsAllowedOrigins: ["https://custom-admin.example.com/"],
    reportService: {
      ...env.reportService,
      async listClients() {
        throw new Error("Simulated internal server failure");
      },
    },
    importService: env.importService,
    UserModel: env.models.User,
    verifyIdToken: async (token) => {
      if (token === "tok-cors-valid") return validTokenUser;
      const err = new Error("Invalid ID token.");
      err.code = "auth/argument-error";
      throw err;
    },
  });

  const server = http.createServer(prodApp);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  try {
    // 1. OPTIONS /api/auth/me from production frontend origin succeeds preflight cleanly before auth
    const preflightRes = await fetch(`${baseUrl}/auth/me`, {
      method: "OPTIONS",
      headers: {
        Origin: prodOrigin,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "Content-Type, Authorization",
      },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get("access-control-allow-origin"), prodOrigin);
    assert.notEqual(preflightRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(preflightRes.headers.get("access-control-allow-credentials"), null);

    const allowMethods = (preflightRes.headers.get("access-control-allow-methods") || "")
      .split(",")
      .map((m) => m.trim().toUpperCase());
    for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      assert.ok(allowMethods.includes(m), `Expected ${m} in Access-Control-Allow-Methods`);
    }

    const allowHeaders = (preflightRes.headers.get("access-control-allow-headers") || "")
      .split(",")
      .map((h) => h.trim().toLowerCase());
    assert.ok(allowHeaders.includes("content-type"));
    assert.ok(allowHeaders.includes("authorization"));

    // 2. GET /api/auth/me with valid authentication token succeeds and preserves CORS headers
    const authOkRes = await fetch(`${baseUrl}/auth/me`, {
      method: "GET",
      headers: {
        Origin: prodOrigin,
        Authorization: "Bearer tok-cors-valid",
      },
    });
    assert.equal(authOkRes.status, 200);
    assert.equal(authOkRes.headers.get("access-control-allow-origin"), prodOrigin);
    const authOkJson = await authOkRes.json();
    assert.equal(authOkJson.success, true);
    assert.equal(authOkJson.user.uid, validTokenUser.uid);

    // 3. Unauthorized requests (missing and invalid token) still include CORS headers for approved origin
    const missingAuthRes = await fetch(`${baseUrl}/auth/me`, {
      method: "GET",
      headers: { Origin: prodOrigin },
    });
    assert.equal(missingAuthRes.status, 401);
    assert.equal(missingAuthRes.headers.get("access-control-allow-origin"), prodOrigin);

    const invalidAuthRes = await fetch(`${baseUrl}/auth/me`, {
      method: "GET",
      headers: {
        Origin: prodOrigin,
        Authorization: "Bearer invalid-token",
      },
    });
    assert.equal(invalidAuthRes.status, 401);
    assert.equal(invalidAuthRes.headers.get("access-control-allow-origin"), prodOrigin);

    // 4. Requests from unapproved origins NEVER receive Access-Control-Allow-Origin
    for (const badOrigin of [unapprovedOrigin, lookalikeOrigin, "http://localhost:3002"]) {
      const badPreflight = await fetch(`${baseUrl}/auth/me`, {
        method: "OPTIONS",
        headers: {
          Origin: badOrigin,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "Authorization",
        },
      });
      assert.equal(badPreflight.status, 204);
      assert.equal(
        badPreflight.headers.get("access-control-allow-origin"),
        null,
        `Unapproved origin ${badOrigin} must not receive ACAO on preflight`
      );

      const badAuthRes = await fetch(`${baseUrl}/auth/me`, {
        method: "GET",
        headers: {
          Origin: badOrigin,
          Authorization: "Bearer tok-cors-valid",
        },
      });
      assert.equal(badAuthRes.status, 200);
      assert.equal(
        badAuthRes.headers.get("access-control-allow-origin"),
        null,
        `Unapproved origin ${badOrigin} must not receive ACAO on GET`
      );

      const badNotFoundRes = await fetch(`${baseUrl}/does-not-exist`, {
        method: "GET",
        headers: { Origin: badOrigin },
      });
      assert.equal(badNotFoundRes.status, 404);
      assert.equal(badNotFoundRes.headers.get("access-control-allow-origin"), null);
    }

    // 5. CORS headers are present on error responses (403, 400 malformed JSON, 404) for approved origin
    const previewForbiddenRes = await fetch(`${baseUrl}/clients`, {
      method: "GET",
      headers: {
        Origin: prodOrigin,
        Authorization: "Bearer tok-cors-valid",
        "x-preview-token": "some-preview-token",
      },
    });
    assert.equal(previewForbiddenRes.status, 403);
    assert.equal(previewForbiddenRes.headers.get("access-control-allow-origin"), prodOrigin);

    const badJsonRes = await fetch(`${baseUrl}/auth/sync-profile`, {
      method: "POST",
      headers: {
        Origin: prodOrigin,
        Authorization: "Bearer tok-cors-valid",
        "Content-Type": "application/json",
      },
      body: "{bad-json",
    });
    assert.equal(badJsonRes.status, 400);
    assert.equal(badJsonRes.headers.get("access-control-allow-origin"), prodOrigin);

    const notFoundRes = await fetch(`${baseUrl}/non-existent-endpoint`, {
      method: "GET",
      headers: { Origin: prodOrigin },
    });
    assert.equal(notFoundRes.status, 404);
    assert.equal(notFoundRes.headers.get("access-control-allow-origin"), prodOrigin);

    const serverErrRes = await fetch(`${baseUrl}/clients`, {
      method: "GET",
      headers: {
        Origin: prodOrigin,
        Authorization: "Bearer tok-cors-valid",
      },
    });
    assert.equal(serverErrRes.status, 500);
    assert.equal(serverErrRes.headers.get("access-control-allow-origin"), prodOrigin);

    const badOriginServerErrRes = await fetch(`${baseUrl}/clients`, {
      method: "GET",
      headers: {
        Origin: unapprovedOrigin,
        Authorization: "Bearer tok-cors-valid",
      },
    });
    assert.equal(badOriginServerErrRes.status, 500);
    assert.equal(badOriginServerErrRes.headers.get("access-control-allow-origin"), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // 6. Localhost development origins continue working in development/env-configured mode
  const devApp = createApp({
    nodeEnv: "development",
    clientUrl: "http://localhost:3002",
    reportService: env.reportService,
    importService: env.importService,
    UserModel: env.models.User,
    verifyIdToken: async () => validTokenUser,
  });
  const devServer = http.createServer(devApp);
  await new Promise((resolve) => devServer.listen(0, "127.0.0.1", resolve));
  const devBaseUrl = `http://127.0.0.1:${devServer.address().port}/api`;
  try {
    const devPreflight = await fetch(`${devBaseUrl}/auth/me`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:3002",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "Authorization",
      },
    });
    assert.equal(devPreflight.status, 204);
    assert.equal(
      devPreflight.headers.get("access-control-allow-origin"),
      "http://localhost:3002"
    );
  } finally {
    await new Promise((resolve) => devServer.close(resolve));
  }
});

test("Multi-account organization isolation protects Athea JIO IPO data, assigns fresh orgs on signup, blocks ID traversal, and allows explicit Athea members", async () => {
  const env = createTestEnvironment();
  const atheaOrgId = new mongoose.Types.ObjectId("6b124b0aed5d560d1842e77e");
  const atheaClientId = new mongoose.Types.ObjectId("6b0fe080726964ac3c29bdb1");
  const jioReportId = new mongoose.Types.ObjectId("6b0fe094b5b68e9275ce6840");

  // Seed existing Athea Super Admin + JIO IPO Client + Report + WorkEntry matching production IDs
  await env.models.User.create({
    _id: atheaOrgId,
    uid: "uid-athea-owner",
    email: "atheatechlab@gmail.com",
    name: "Renuka Pangam",
    role: "super_admin",
    organizationId: atheaOrgId,
    organizationName: "Athea",
    organizationRole: "owner",
    inviteStatus: "active",
    emailVerified: true,
  });

  await env.models.Client.create({
    _id: atheaClientId,
    organizationId: atheaOrgId,
    createdByUid: "uid-athea-owner",
    name: "JIO IPO",
    industry: "Telecom & Digital",
    status: "Active",
  });

  const jioToken = "wr_tok_jioipo_isolation_test";
  await env.models.Report.create({
    _id: jioReportId,
    organizationId: atheaOrgId,
    createdByUid: "uid-athea-owner",
    clientId: atheaClientId,
    title: "December 2026  JIO IPO",
    periodStart: new Date("2026-12-01"),
    periodEnd: new Date("2026-12-31"),
    status: "Published",
    publicToken: jioToken,
  });

  const jioEntry = await env.models.WorkEntry.create({
    clientId: atheaClientId,
    reportId: jioReportId,
    postUrl: "https://www.instagram.com/reel/DfCu8PWzym0/",
    normalizedUrl: "https://instagram.com/reel/DfCu8PWzym0/",
    platform: "Instagram",
    category: "Reel",
    deliverable: "JIO IPO Reel",
    date: "2026-12-01",
    views: 736,
    likes: 42,
    comments: 5,
    status: "Published",
  });

  const tokenDirectory = {
    "tok-athea-owner": {
      uid: "uid-athea-owner",
      email: "atheatechlab@gmail.com",
      email_verified: true,
      name: "Renuka Pangam",
      firebase: { sign_in_provider: "password" },
    },
    "tok-new-indep": {
      uid: "uid-new-indep",
      email: "founder@independent.io",
      email_verified: true,
      name: "Independent Founder",
      firebase: { sign_in_provider: "password" },
    },
    "tok-athea-member-unverified": {
      uid: "uid-athea-spoof",
      email: "member@athea.com",
      email_verified: false, // Must NEVER claim pending invite while unverified!
      name: "Spoof Member",
      firebase: { sign_in_provider: "password" },
    },
    "tok-athea-member-verified": {
      uid: "uid-athea-member",
      email: "member@athea.com",
      email_verified: true,
      name: "Athea Team Member",
      firebase: { sign_in_provider: "google.com" },
    },
  };

  const app = createApp({
    reportService: env.reportService,
    importService: env.importService,
    UserModel: env.models.User,
    superAdminEmails: ["atheatechlab@gmail.com"],
    verifyIdToken: async (token) => {
      if (!tokenDirectory[token]) {
        const err = new Error("Invalid ID token.");
        err.code = "auth/argument-error";
        throw err;
      }
      return tokenDirectory[token];
    },
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  try {
    // TEST A: Existing Athea account logs in and accesses JIO IPO client/report/entries
    const atheaMe = await fetch(`${baseUrl}/auth/me`, {
      headers: { Authorization: "Bearer tok-athea-owner" },
    });
    assert.equal(atheaMe.status, 200);
    const atheaMeJson = await atheaMe.json();
    assert.equal(atheaMeJson.user.organizationId, String(atheaOrgId));
    assert.equal(atheaMeJson.user.organizationName, "Athea");

    const atheaClients = await (
      await fetch(`${baseUrl}/clients`, {
        headers: { Authorization: "Bearer tok-athea-owner" },
      })
    ).json();
    assert.equal(atheaClients.clients.length, 1);
    assert.equal(atheaClients.clients[0].id, String(atheaClientId));

    const atheaJioReport = await fetch(
      `${baseUrl}/clients/${atheaClientId}/reports/${jioReportId}`,
      { headers: { Authorization: "Bearer tok-athea-owner" } }
    );
    assert.equal(atheaJioReport.status, 200);
    const atheaJioJson = await atheaJioReport.json();
    assert.equal(atheaJioJson.report.title, "December 2026  JIO IPO");
    assert.equal(atheaJioJson.report.stats.totalViews, 736);

    // TEST B: Brand-new independent account gets its own isolated organization & sees 0 Athea data
    const indepMe = await (
      await fetch(`${baseUrl}/auth/me`, {
        headers: { Authorization: "Bearer tok-new-indep" },
      })
    ).json();
    assert.ok(indepMe.user.organizationId);
    assert.notEqual(indepMe.user.organizationId, String(atheaOrgId));
    assert.equal(indepMe.user.organizationRole, "owner");

    const indepClientsList = await (
      await fetch(`${baseUrl}/clients`, {
        headers: { Authorization: "Bearer tok-new-indep" },
      })
    ).json();
    assert.deepEqual(indepClientsList.clients, []);

    // Forged organizationId in POST /clients and POST /auth/sync-profile MUST be ignored
    const spoofSync = await (
      await fetch(`${baseUrl}/auth/sync-profile`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok-new-indep",
        },
        body: JSON.stringify({
          name: "New Name",
          organizationId: String(atheaOrgId),
          role: "super_admin",
        }),
      })
    ).json();
    assert.notEqual(spoofSync.user.organizationId, String(atheaOrgId));
    assert.equal(spoofSync.user.role, "user");

    const createdIndepClientRes = await fetch(`${baseUrl}/clients`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok-new-indep",
      },
      body: JSON.stringify({
        name: "Independent Brand",
        organizationId: String(atheaOrgId), // Must be ignored by server!
      }),
    });
    assert.equal(createdIndepClientRes.status, 201);
    const createdIndepClient = await createdIndepClientRes.json();
    assert.equal(
      String(createdIndepClient.client.organizationId),
      indepMe.user.organizationId
    );
    assert.notEqual(
      String(createdIndepClient.client.organizationId),
      String(atheaOrgId)
    );

    // Athea must NEVER see the independent user's client either!
    const atheaClientsAfter = await (
      await fetch(`${baseUrl}/clients`, {
        headers: { Authorization: "Bearer tok-athea-owner" },
      })
    ).json();
    assert.equal(atheaClientsAfter.clients.length, 1);
    assert.equal(atheaClientsAfter.clients[0].id, String(atheaClientId));

    // TEST C: Independent account trying direct ID/URL access to Athea / JIO IPO gets 404 (or 403)
    const crossTenantReads = [
      ["GET", `${baseUrl}/clients/${atheaClientId}`],
      ["PATCH", `${baseUrl}/clients/${atheaClientId}`],
      ["GET", `${baseUrl}/clients/${atheaClientId}/reports`],
      ["POST", `${baseUrl}/clients/${atheaClientId}/reports`],
      ["GET", `${baseUrl}/clients/${atheaClientId}/reports/${jioReportId}`],
      ["PATCH", `${baseUrl}/clients/${atheaClientId}/reports/${jioReportId}`],
      ["POST", `${baseUrl}/clients/${atheaClientId}/reports/${jioReportId}/toggle-publish`],
      ["POST", `${baseUrl}/clients/${atheaClientId}/reports/${jioReportId}/new-link`],
      ["GET", `${baseUrl}/clients/${atheaClientId}/reports/${jioReportId}/entries`],
      ["GET", `${baseUrl}/clients/${atheaClientId}/reports/${jioReportId}/entries/export`],
      ["POST", `${baseUrl}/clients/${atheaClientId}/reports/${jioReportId}/entries/bulk-delete`],
      ["GET", `${baseUrl}/clients/${atheaClientId}/reports/${jioReportId}/imports`],
    ];
    for (const [method, url] of crossTenantReads) {
      const res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok-new-indep",
        },
        body:
          method === "POST" || method === "PATCH"
            ? JSON.stringify({ title: "Hijack", entryIds: [String(jioEntry._id)] })
            : undefined,
      });
      assert.ok(
        res.status === 404 || res.status === 403,
        `Expected 404 or 403 for ${method} ${url}, got ${res.status}`
      );
    }

    // Verify JIO IPO report and entry were completely untouched after all cross-tenant attempts
    const jioStillIntact = await env.models.WorkEntry.findById(jioEntry._id).lean();
    assert.equal(jioStillIntact.views, 736);
    assert.equal(jioStillIntact.likes, 42);
    assert.equal(jioStillIntact.comments, 5);

    // TEST E: Authorized Athea invitation grants member access cleanly ONLY after email verification
    const indepInviteAttempt = await fetch(`${baseUrl}/auth/organization/members`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tok-athea-owner",
      },
      body: JSON.stringify({ email: "member@athea.com", name: "Athea Analyst" }),
    });
    assert.equal(indepInviteAttempt.status, 201);

    // Unverified user with that email must NOT claim the pending Athea invite
    const unverifiedMemberMe = await (
      await fetch(`${baseUrl}/auth/me`, {
        headers: { Authorization: "Bearer tok-athea-member-unverified" },
      })
    ).json();
    assert.notEqual(unverifiedMemberMe.user.organizationId, String(atheaOrgId));

    // Verified invited Athea member joins Athea org cleanly and accesses JIO IPO report
    const verifiedMemberMe = await (
      await fetch(`${baseUrl}/auth/me`, {
        headers: { Authorization: "Bearer tok-athea-member-verified" },
      })
    ).json();
    assert.equal(verifiedMemberMe.user.organizationId, String(atheaOrgId));
    assert.equal(verifiedMemberMe.user.organizationRole, "member");

    const memberClientsRes = await (
      await fetch(`${baseUrl}/clients`, {
        headers: { Authorization: "Bearer tok-athea-member-verified" },
      })
    ).json();
    assert.equal(memberClientsRes.clients.length, 1);
    assert.equal(memberClientsRes.clients[0].id, String(atheaClientId));

    const memberJioRes = await fetch(
      `${baseUrl}/clients/${atheaClientId}/reports/${jioReportId}`,
      { headers: { Authorization: "Bearer tok-athea-member-verified" } }
    );
    assert.equal(memberJioRes.status, 200);
    assert.equal((await memberJioRes.json()).report.stats.totalViews, 736);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Automatic & reliable Views collection: IG/FB Graph video insights, Apify quota failover, freshness reuse, concurrent locks, error preservation, credential diagnostics, and cron auth", async () => {
  const orgId = new mongoose.Types.ObjectId();
  const clientId = new mongoose.Types.ObjectId();
  const reportId = new mongoose.Types.ObjectId();

  // Mock in-memory stores supporting WorkEntry, Client, Report, and viewsSyncLock
  const entries = [
    {
      _id: new mongoose.Types.ObjectId(),
      clientId,
      reportId,
      postUrl: "https://www.instagram.com/reel/IgMissingApify1/",
      normalizedUrl: "https://instagram.com/reel/IgMissingApify1/",
      platform: "Instagram",
      category: "Reel",
      page: "@creator_gated",
      pagePostId: "IgMissingApify1",
      views: null,
      likes: 410,
      comments: 19,
      shares: null,
      metricOverrides: { views: null, likes: null, shares: null, comments: null },
      metricStatus: "partial",
      metricDetails: { views: { status: "unavailable", reason: "Initial missing views" } },
      dataSource: "Instagram Public Live Data",
      fetchedAt: null,
      lastUpdatedAt: null,
    },
    {
      _id: new mongoose.Types.ObjectId(),
      clientId,
      reportId,
      postUrl: "https://www.instagram.com/reel/IgFreshSkip2/",
      normalizedUrl: "https://instagram.com/reel/IgFreshSkip2/",
      platform: "Instagram",
      category: "Reel",
      page: "@creator_fresh",
      pagePostId: "IgFreshSkip2",
      views: 92000,
      likes: 1200,
      comments: 55,
      shares: null,
      metricOverrides: { views: null, likes: null, shares: null, comments: null },
      metricStatus: "verified",
      metricDetails: { views: { status: "verified", reason: "" } },
      dataSource: "Instagram Reels Grid Live Data",
      fetchedAt: new Date(),
      lastUpdatedAt: new Date(),
    },
    {
      _id: new mongoose.Types.ObjectId(),
      clientId,
      reportId,
      postUrl: "https://www.instagram.com/reel/IgStalePreserve3/",
      normalizedUrl: "https://instagram.com/reel/IgStalePreserve3/",
      platform: "Instagram",
      category: "Reel",
      page: "@creator_ratelimit",
      pagePostId: "IgStalePreserve3",
      views: 5400,
      likes: 330,
      comments: 28,
      shares: null,
      metricOverrides: { views: null, likes: null, shares: null, comments: null },
      metricStatus: "verified",
      metricDetails: { views: { status: "verified", reason: "" } },
      dataSource: "Instagram Reels Grid Live Data",
      fetchedAt: new Date(Date.now() - 48 * 3600 * 1000),
      lastUpdatedAt: new Date(Date.now() - 48 * 3600 * 1000),
    },
    {
      _id: new mongoose.Types.ObjectId(),
      clientId,
      reportId,
      postUrl: "https://www.facebook.com/reel/777888999000/",
      normalizedUrl: "https://facebook.com/reel/777888999000/",
      platform: "Facebook",
      category: "Reel",
      page: "Brand FB Page",
      pagePostId: "777888999000",
      views: null,
      likes: 88,
      comments: 14,
      shares: 9,
      metricOverrides: { views: null, likes: null, shares: null, comments: null },
      metricStatus: "partial",
      metricDetails: { views: { status: "unavailable", reason: "Missing FB reel views" } },
      dataSource: "Facebook Public Live Data",
      fetchedAt: null,
      lastUpdatedAt: null,
    },
    {
      _id: new mongoose.Types.ObjectId(),
      clientId,
      reportId,
      postUrl: "https://www.instagram.com/p/IgStaticNull4/",
      normalizedUrl: "https://instagram.com/p/IgStaticNull4/",
      platform: "Instagram",
      category: "Static Post",
      page: "@static_creator",
      pagePostId: "IgStaticNull4",
      views: null,
      likes: 205,
      comments: 11,
      shares: null,
      metricStatus: "verified",
      metricDetails: {
        views: { status: "not_applicable", reason: "Static post has no views" },
      },
      dataSource: "Instagram Public Live Data",
      fetchedAt: new Date(),
      lastUpdatedAt: new Date(),
    },
    {
      _id: new mongoose.Types.ObjectId(),
      clientId,
      reportId,
      postUrl: "https://www.facebook.com/photo?fbid=1234567890",
      normalizedUrl: "https://facebook.com/photo?fbid=1234567890",
      platform: "Facebook",
      category: "Static Post",
      page: "Brand FB Page",
      pagePostId: "1234567890",
      views: null,
      likes: 77,
      comments: 6,
      shares: 2,
      metricStatus: "verified",
      metricDetails: {
        views: { status: "not_applicable", reason: "Static post has no views" },
      },
      dataSource: "Facebook Public Live Data",
      fetchedAt: new Date(),
      lastUpdatedAt: new Date(),
    },
  ];

  const reportDoc = {
    _id: reportId,
    organizationId: orgId,
    clientId,
    title: "Automated Views Sync Test Report",
    projectName: "Campaign",
    owner: "Ops",
    periodStart: new Date("2026-12-01"),
    periodEnd: new Date("2026-12-31"),
    status: "Published",
    publicToken: "wr_tok_auto_views_test",
    metricOverrides: { totalViews: null, totalLikes: null, totalComments: null, totalShares: null },
    viewsSyncLock: { lockedBy: "", lockedAt: null, expiresAt: null },
  };

  function matchSimpleFilter(doc, filter = {}) {
    if (!filter || typeof filter !== "object") return true;
    for (const [key, val] of Object.entries(filter)) {
      if (key === "$and") {
        if (!val.every((clause) => matchSimpleFilter(doc, clause))) return false;
        continue;
      }
      if (key === "$or") {
        if (!val.some((clause) => matchSimpleFilter(doc, clause))) return false;
        continue;
      }
      const parts = key.split(".");
      let cur = doc;
      for (const p of parts) {
        cur = cur?.[p];
      }
      if (val && typeof val === "object" && !(val instanceof Date) && !(val instanceof mongoose.Types.ObjectId) && !Array.isArray(val) && !(val instanceof RegExp)) {
        if ("$eq" in val && String(cur) !== String(val.$eq)) return false;
        if ("$ne" in val && String(cur ?? "") === String(val.$ne ?? "")) return false;
        if ("$gt" in val && !(String(cur) > String(val.$gt))) return false;
        if ("$lt" in val) {
          const curMs = cur instanceof Date ? cur.getTime() : cur ? new Date(cur).getTime() : null;
          const cmpMs = val.$lt instanceof Date ? val.$lt.getTime() : new Date(val.$lt).getTime();
          if (curMs === null || Number.isNaN(curMs) || !(curMs < cmpMs)) return false;
        }
        if ("$lte" in val) {
          const curMs = cur instanceof Date ? cur.getTime() : cur ? new Date(cur).getTime() : null;
          const cmpMs = val.$lte instanceof Date ? val.$lte.getTime() : new Date(val.$lte).getTime();
          if (curMs === null || Number.isNaN(curMs) || !(curMs <= cmpMs)) return false;
        }
        if ("$in" in val && !val.$in.map(String).includes(String(cur))) return false;
        if ("$exists" in val) {
          const exists = cur !== undefined;
          if (Boolean(val.$exists) !== exists) return false;
        }
        continue;
      }
      if (val instanceof RegExp) {
        if (!val.test(String(cur || ""))) return false;
        continue;
      }
      if (val === null) {
        if (cur !== null && cur !== undefined) return false;
      } else if (String(cur) !== String(val)) {
        return false;
      }
    }
    return true;
  }

  const makeCursor = (rows) => {
    let list = [...rows];
    const cursor = {
      sort(spec = {}) {
        if (spec._id === 1) {
          list.sort((a, b) => String(a._id).localeCompare(String(b._id)));
        }
        return cursor;
      },
      limit(n) {
        list = list.slice(0, n);
        return cursor;
      },
      select() {
        return cursor;
      },
      lean: async () => list.map((d) => ({ ...d, metricDetails: structuredClone(d.metricDetails || {}) })),
      then: (res, rej) => Promise.resolve(list).then(res, rej),
    };
    return cursor;
  };

  const ClientModel = {
    findOne: (filter) => ({
      select: () => ({
        lean: async () =>
          String(filter?._id) === String(clientId) &&
          (!filter?.organizationId || String(filter.organizationId) === String(orgId))
            ? { _id: clientId, organizationId: orgId, name: "Sync Client" }
            : null,
      }),
    }),
  };

  const ReportModel = {
    findOne: (filter) => ({
      select: () => ({
        lean: async () =>
          (!filter?._id || String(filter._id) === String(reportId)) &&
          (!filter?.organizationId || String(filter.organizationId) === String(orgId))
            ? { ...reportDoc }
            : null,
      }),
      lean: async () =>
        (!filter?._id || String(filter._id) === String(reportId)) &&
        (!filter?.organizationId || String(filter.organizationId) === String(orgId))
          ? { ...reportDoc }
          : null,
    }),
    find: () => ({
      select: () => ({
        lean: async () => [{ ...reportDoc }],
      }),
    }),
    findOneAndUpdate: async (filter, update) => {
      if (
        filter?.["viewsSyncLock.expiresAt"] ||
        (Array.isArray(filter?.$or) && filter.$or.some((c) => "viewsSyncLock.expiresAt" in c))
      ) {
        const exp = reportDoc.viewsSyncLock?.expiresAt;
        if (exp && exp.getTime() > Date.now()) {
          return null;
        }
      }
      if (update?.$set) Object.assign(reportDoc, update.$set);
      return { ...reportDoc };
    },
    updateOne: async (filter, update) => {
      if (filter?.["viewsSyncLock.lockedBy"] && reportDoc.viewsSyncLock?.lockedBy !== filter["viewsSyncLock.lockedBy"]) {
        return { modifiedCount: 0 };
      }
      if (update?.$set) Object.assign(reportDoc, update.$set);
      return { modifiedCount: 1 };
    },
  };

  const EntryModel = {
    find: (filter) => makeCursor(entries.filter((e) => matchSimpleFilter(e, filter))),
    findOne: (filter) => ({
      lean: async () => {
        const hit = entries.find((e) => matchSimpleFilter(e, filter));
        return hit ? { ...hit, metricDetails: structuredClone(hit.metricDetails || {}) } : null;
      },
    }),
    countDocuments: async (filter) => entries.filter((e) => matchSimpleFilter(e, filter)).length,
    aggregate: async (pipeline = []) => {
      const matchClause = pipeline.find((s) => s.$match)?.$match;
      const matched = entries.filter((e) => matchSimpleFilter(e, matchClause || {}));
      if (pipeline.some((s) => s.$group && s.$group.totalEntries)) {
        const nums = (f) => matched.map((m) => m[f]).filter((v) => typeof v === "number");
        const sum = (arr) => arr.reduce((a, b) => a + b, 0);
        return [
          {
            totalEntries: matched.length,
            reelsCount: matched.filter((m) => m.category === "Reel").length,
            staticCount: matched.filter((m) => m.category === "Static Post").length,
            totalViews: sum(nums("views")),
            viewsAvailableCount: nums("views").length,
            totalLikes: sum(nums("likes")),
            likesAvailableCount: nums("likes").length,
            totalShares: sum(nums("shares")),
            sharesAvailableCount: nums("shares").length,
            totalComments: sum(nums("comments")),
            commentsAvailableCount: nums("comments").length,
          },
        ];
      }
      if (matched.length === 0) return [];
      return [{ _id: reportId, clientId, pendingCount: matched.length }];
    },
    findOneAndUpdate: async (filter, update) => {
      const idx = entries.findIndex((e) => matchSimpleFilter(e, filter));
      if (idx === -1) return null;
      const doc = entries[idx];
      if (update?.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k === "metricDetails.views") {
            doc.metricDetails = { ...(doc.metricDetails || {}), views: v };
          } else {
            doc[k] = v;
          }
        }
      }
      return { ...doc, metricDetails: structuredClone(doc.metricDetails || {}) };
    },
  };

  // Track external fetch counts & Apify run counts strictly
  let apifyRunCount = 0;
  let fbGraphVideoInsightsCalled = 0;
  let metaFetchCalls = 0;

  const mockApifyHttp = {
    async get(url, config = {}) {
      const tok = config?.params?.token;
      if (url === "/users/me/limits") {
        // Simulate exhausted primary token ($0.05 remaining) failing over cleanly to secondary ($4.95)
        if (tok === "apify_tok_low_secret") {
          return {
            data: { data: { limits: { maxMonthlyUsageUsd: 5 }, current: { monthlyUsageUsd: 4.95 } } },
          };
        }
        return {
          data: { data: { limits: { maxMonthlyUsageUsd: 5 }, current: { monthlyUsageUsd: 0.05 } } },
        };
      }
      if (url === "/actor-runs/run_apify_1") {
        return { data: { data: { id: "run_apify_1", status: "SUCCEEDED", defaultDatasetId: "ds_1" } } };
      }
      if (url === "/datasets/ds_1/items") {
        return {
          data: [
            { code: "IgMissingApify1", metrics: { ig_play_count: 140012, play_count: 140012, view_count: null } },
          ],
        };
      }
      throw new Error(`Unexpected Apify GET ${url}`);
    },
    async post(url, body, config = {}) {
      assert.equal(config?.params?.token, "apify_tok_healthy_secret", "Must pick healthy backup Apify token automatically");
      apifyRunCount += 1;
      assert.deepEqual(body.urls, ["https://instagram.com/reel/IgMissingApify1/"]);
      return {
        data: { data: { id: "run_apify_1", status: "SUCCEEDED", defaultDatasetId: "ds_1" } },
      };
    },
  };

  // Fake Meta Graph HTTP simulating 190/492 Page Role + 2FA error cleanly for credential inspection,
  // PLUS a dedicated healthy Graph MetaApiService instance to verify video_insights & reject reach/impressions
  const failingGraphMeta = new MetaApiService({
    apifyHttpClient: mockApifyHttp,
    apifyTokens: [
      { envName: "APIFY_TOKEN", token: "apify_tok_low_secret" },
      { envName: "APIFY_TOKEN1", token: "apify_tok_healthy_secret" },
    ],
    httpClient: {
      async get(url) {
        if (url === "/me") {
          const err = new Error("HTTP 400");
          err.response = {
            status: 400,
            data: { error: { code: 190, error_subcode: 492, message: "2FA required for Page admin." } },
          };
          throw err;
        }
        if (url === "/debug_token") {
          const err = new Error("HTTP 400");
          err.response = { status: 400, data: { error: { code: 190, message: "Invalid signature" } } };
          throw err;
        }
        throw new Error(`Unexpected Meta GET ${url}`);
      },
    },
    publicHttpClient: { async get() { return { data: "" }; } },
  });
  failingGraphMeta.getAccessToken = () => "meta_secret_token_never_expose";

  // 1) Credential diagnostics: verifies failover quota detection + 190/492 error without exposing ANY secret value
  const diag = await failingGraphMeta.inspectCredentials();
  assert.equal(diag.meta.tokenStatus, "role_or_2fa_required");
  assert.equal(diag.apify.accounts[0].usable, false);
  assert.equal(diag.apify.accounts[1].usable, true);
  assert.equal(diag.apify.accounts[1].remainingUsd, 4.95);
  const serializedDiag = JSON.stringify(diag);
  assert.equal(serializedDiag.includes("meta_secret_token_never_expose"), false);
  assert.equal(serializedDiag.includes("apify_tok_healthy_secret"), false);
  assert.equal(serializedDiag.includes("apify_tok_low_secret"), false);

  // 2) Official Facebook Video Insights & Instagram Graph Views metric validation (never substitute plays/reach)
  const healthyGraphMeta = new MetaApiService({
    apifyHttpClient: mockApifyHttp,
    apifyTokens: [],
    httpClient: {
      async get(url, config = {}) {
        if (url === "/me/accounts") {
          return { data: { data: [{ id: "page_1", name: "Official Page", instagram_business_account: { id: "ig_biz_1" } }] } };
        }
        if (url === "/page_1_777888999000") {
          return {
            data: {
              id: "page_1_777888999000",
              message: "Official FB Reel",
              attachments: { data: [{ media_type: "video", target: { id: "vid_777" } }] },
              reactions: { summary: { total_count: 88 } },
              comments: { summary: { total_count: 14 } },
              shares: { count: 9 },
            },
          };
        }
        if (url === "/vid_777/video_insights") {
          fbGraphVideoInsightsCalled += 1;
          assert.equal(config.params.metric, "total_video_views");
          return { data: { data: [{ name: "total_video_views", values: [{ value: 33445 }] }] } };
        }
        if (url === "/ig_biz_1/media") {
          return { data: { data: [{ id: "ig_media_plays_only", shortcode: "PlaysOnly1", media_type: "REELS", media_product_type: "REELS", like_count: 50, comments_count: 4 }] } };
        }
        if (url === "/ig_media_plays_only/insights") {
          // Return only deprecated/non-views "plays" & "reach" — MUST be rejected (views stays null)
          return {
            data: {
              data: [
                { name: "plays", values: [{ value: 99999 }] },
                { name: "reach", values: [{ value: 88888 }] },
              ],
            },
          };
        }
        throw new Error(`Unexpected Graph GET ${url}`);
      },
    },
    publicHttpClient: { async get() { return { data: "" }; } },
  });

  const fbOfficialRes = await healthyGraphMeta.fetchFacebookGraphMetrics({
    normalizedUrl: "https://facebook.com/reel/777888999000/",
    inferredCategory: "Reel",
    pagePostId: "777888999000",
    token: "valid_tok",
  });
  assert.equal(fbGraphVideoInsightsCalled, 1);
  assert.equal(fbOfficialRes.views, 33445);
  assert.equal(fbOfficialRes.metricDetails.views.status, "verified");

  const igRejectedPlays = await healthyGraphMeta.fetchInstagramGraphMetrics({
    normalizedUrl: "https://instagram.com/reel/PlaysOnly1/",
    inferredCategory: "Reel",
    pagePostId: "PlaysOnly1",
    token: "valid_tok",
  });
  assert.equal(igRejectedPlays.views, null, "Must never substitute plays or reach for IG Graph views");

  // 3) Full ReportService automatic sync test (Grid -> Apify batch failover, fresh reuse, 429 error preserves old views)
  const capturedLogs = [];
  const fakeMetaForSync = {
    async fetchPostMetrics({ normalizedUrl, platform, inferredCategory, allowApifyFallback }) {
      metaFetchCalls += 1;
      assert.notEqual(
        normalizedUrl,
        "https://instagram.com/reel/IgFreshSkip2/",
        "Fresh verified entry must NOT trigger external fetch"
      );
      if (normalizedUrl.includes("IgStalePreserve3")) {
        const err = new Error("Rate limit 429 exceeded");
        err.code = "RATE_LIMITED";
        err.retryable = true;
        throw err;
      }
      if (normalizedUrl.includes("IgMissingApify1")) {
        if (allowApifyFallback) {
          const apifyMap = await failingGraphMeta.fetchInstagramReelsViaApify([
            { shortcode: "IgMissingApify1", postUrl: normalizedUrl },
          ]);
          const matched = apifyMap.resultsByShortcode.get("IgMissingApify1");
          return {
            views: matched.views,
            category: "Reel",
            dataSource: matched.source,
            metricDetails: { views: { status: "verified", reason: "" } },
            fetchedAt: new Date(),
          };
        }
        return {
          views: null,
          category: "Reel",
          dataSource: "Instagram Public Live Data",
          metricDetails: {
            views: { status: "unavailable", reason: "IG Grid login gated", errorCode: "IG_GRID_LOGIN_GATED" },
          },
          fetchedAt: new Date(),
        };
      }
      if (platform === "Facebook" && inferredCategory === "Reel") {
        return {
          views: 33445,
          category: "Reel",
          dataSource: "Facebook Public Live Data",
          metricDetails: { views: { status: "verified", reason: "" } },
          fetchedAt: new Date(),
        };
      }
      return {
        views: null,
        category: "Static Post",
        dataSource: `${platform} Public Live Data`,
        metricDetails: { views: { status: "not_applicable", reason: "Static post" } },
        fetchedAt: new Date(),
      };
    },
    async fetchInstagramReelsViaApify(items) {
      return failingGraphMeta.fetchInstagramReelsViaApify(items);
    },
    async inspectCredentials(opts) {
      return failingGraphMeta.inspectCredentials(opts);
    },
  };

  const syncService = createReportService({
    Client: ClientModel,
    Report: ReportModel,
    WorkEntry: EntryModel,
    metaApiService: fakeMetaForSync,
    logger: { log: (msg) => capturedLogs.push(JSON.parse(msg)) },
  });

  // 3a) Test concurrency lock when report is already locked by another worker
  reportDoc.viewsSyncLock = {
    lockedBy: "other-worker",
    lockedAt: new Date(),
    expiresAt: new Date(Date.now() + 60000),
  };
  const skippedLockCycle = await syncService.runAutomaticViewsSyncCycle();
  assert.equal(skippedLockCycle.reportsLockedSkipped, 1);
  assert.equal(apifyRunCount, 0);

  // Release lock and run automatic sync cycle
  reportDoc.viewsSyncLock = { lockedBy: "", lockedAt: null, expiresAt: null };
  const cycle = await syncService.runAutomaticViewsSyncCycle({
    allowApifyFallback: true,
    maxBatchesPerReport: 2,
  });

  assert.equal(cycle.reportsSynced, 1);
  assert.equal(cycle.apifyResolvedCount, 1);
  assert.equal(apifyRunCount, 1, "Apify must run ONCE as single batch for missing IG Reel only");
  assert.equal(entries[0].views, 140012, "Missing IG Reel persisted Apify ig_play_count");
  assert.equal(entries[0].likes, 410, "Likes preserved");
  assert.equal(entries[0].comments, 19, "Comments preserved");
  assert.equal(entries[1].views, 92000, "Fresh IG Reel preserved untouched");
  assert.equal(entries[2].views, 5400, "Rate-limited stale Reel MUST preserve existing 5400 views");
  assert.equal(entries[2].likes, 330, "Rate-limited stale Reel Likes preserved");
  assert.equal(entries[2].comments, 28, "Rate-limited stale Reel Comments preserved");
  assert.equal(entries[2].metricDetails.views.errorCode, "RATE_LIMITED");
  assert.ok(entries[2].metricDetails.views.attemptedAt instanceof Date);
  assert.equal(entries[3].views, 33445, "FB Reel updated cleanly");
  assert.equal(entries[4].views, null, "IG Static post stays null");
  assert.equal(entries[5].views, null, "FB Static post stays null");

  // 3b) Re-running immediately skips ALL fresh entries & cooling-down failures without re-hitting Apify or Meta!
  const beforeSecondCalls = metaFetchCalls;
  const secondCycle = await syncService.runAutomaticViewsSyncCycle({
    allowApifyFallback: true,
  });
  assert.equal(secondCycle.processed, 0, "Cooldown & freshness prevent repeated duplicate sync calls");
  assert.equal(metaFetchCalls, beforeSecondCalls);
  assert.equal(apifyRunCount, 1, "Repeated cycle must NOT trigger duplicate Apify run");

  // 3c) Concurrent single-entry refresh on the same entry shares in-flight call (1 fetch instead of 2)
  const beforeConcurrentCalls = metaFetchCalls;
  const [concA, concB] = await Promise.all([
    syncService.refreshWorkEntryMetrics(String(clientId), String(reportId), String(entries[4]._id), { organizationId: String(orgId) }),
    syncService.refreshWorkEntryMetrics(String(clientId), String(reportId), String(entries[4]._id), { organizationId: String(orgId) }),
  ]);
  assert.equal(metaFetchCalls - beforeConcurrentCalls, 1, "Concurrent calls on same entry must dedupe into 1 upstream fetch");
  assert.equal(concA.entry.views, null);
  assert.equal(concB.entry.views, null);

  // Verify structured audit log entries recorded cleanly
  assert.ok(capturedLogs.some((l) => l.contentId === "IgMissingApify1" && l.success === true && l.views === 140012));
  assert.ok(capturedLogs.some((l) => l.contentId === "IgStalePreserve3" && l.success === false && l.preservedExistingViews === true));

  // 4) Cron & diagnostics route auth test
  const cronApp = createApp({
    reportService: syncService,
    cronSecret: "cron_test_secret_123",
    verifyIdToken: async (tok) => {
      if (tok === "super-admin-tok") {
        return { uid: "sa_uid", email: "sa@athea.com", email_verified: true };
      }
      if (tok === "member-tok") {
        return { uid: "mem_uid", email: "mem@athea.com", email_verified: true };
      }
      throw new Error("bad tok");
    },
    UserModel: {
      findOne: (q) => ({
        lean: async () =>
          q?.uid === "sa_uid"
            ? { uid: "sa_uid", email: "sa@athea.com", role: "super_admin", organizationId: orgId, organizationRole: "owner" }
            : { uid: "mem_uid", email: "mem@athea.com", role: "member", organizationId: orgId, organizationRole: "member" },
      }),
      findOneAndUpdate: async (q) =>
        q?.uid === "sa_uid"
          ? { uid: "sa_uid", email: "sa@athea.com", role: "super_admin", organizationId: orgId, organizationRole: "owner" }
          : { uid: "mem_uid", email: "mem@athea.com", role: "member", organizationId: orgId, organizationRole: "member" },
    },
    superAdminEmails: ["sa@athea.com"],
    superAdminUids: ["sa_uid"],
  });

  const cronSrv = cronApp.listen(0);
  await new Promise((resolve) => cronSrv.once("listening", resolve));
  try {
    const cronBase = `http://127.0.0.1:${cronSrv.address().port}/api`;
    const unauthRes = await fetch(`${cronBase}/cron/views-sync`, { method: "POST" });
    assert.equal(unauthRes.status, 401);

    const memberRes = await fetch(`${cronBase}/cron/views-sync`, {
      method: "POST",
      headers: { Authorization: "Bearer member-tok" },
    });
    assert.equal(memberRes.status, 403);

    const adminSyncRes = await fetch(`${cronBase}/cron/views-sync`, {
      method: "POST",
      headers: { Authorization: "Bearer super-admin-tok" },
    });
    assert.equal(adminSyncRes.status, 200);
    assert.equal((await adminSyncRes.json()).success, true);

    const cronSecretRes = await fetch(`${cronBase}/cron/views-sync/diagnostics`, {
      headers: { Authorization: "Bearer cron_test_secret_123" },
    });
    assert.equal(cronSecretRes.status, 200);
    const cronDiagJson = await cronSecretRes.json();
    assert.equal(cronDiagJson.success, true);
    assert.ok(Array.isArray(cronDiagJson.recentRefreshLogs));
    assert.equal(cronDiagJson.credentials.meta.tokenStatus, "role_or_2fa_required");
  } finally {
    await new Promise((resolve) => cronSrv.close(resolve));
  }
});

test("Apify multi-token rotation handles 403 platform-feature-disabled, 401 invalid vs 429 rate-limit backoff, cooldown skip, shared account detection, duplicate run protection, and total exhaustion", async () => {
  // 1) Env config picks APIFY_TOKEN as primary and APIFY_TOKEN_2 as secondary (if present in .env)
  if (process.env.APIFY_TOKEN && process.env.APIFY_TOKEN_2) {
    assert.equal(env.apify.tokens[0].label, "primary");
    assert.equal(env.apify.tokens[0].envName, "APIFY_TOKEN");
    assert.equal(env.apify.tokens[1].label, "secondary");
    assert.equal(env.apify.tokens[1].envName, "APIFY_TOKEN_2");
  }

  let fakeNow = 1_700_000_000_000;
  const sleepCalls = [];
  const callLog = [];
  let postRunCount = 0;
  let primaryRateLimitFailCount = 0;
  let primaryMode = "feature_disabled"; // "feature_disabled" | "rate_limit_then_ok" | "invalid_401" | "exhausted_402"
  let secondaryMode = "ok"; // "ok" | "exhausted" | "shared_account"

  const mgr = new ApifyTokenManager({
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      sleepCalls.push(ms);
    },
    tokens: [
      { label: "primary", envName: "APIFY_TOKEN", token: "apify_api_SECRET_PRIMARY_111" },
      { label: "secondary", envName: "APIFY_TOKEN_2", token: "apify_api_SECRET_SECONDARY_222" },
    ],
    httpClient: {
      async get(url, config = {}) {
        const tok = config?.params?.token;
        const who = tok === "apify_api_SECRET_PRIMARY_111" ? "primary" : "secondary";
        callLog.push(`GET ${url} [${who}]`);

        if (url === "/users/me") {
          return {
            data: {
              data: {
                id:
                  who === "primary"
                    ? "acc_primary_id"
                    : secondaryMode === "shared_account"
                      ? "acc_primary_id"
                      : "acc_secondary_id",
              },
            },
          };
        }
        if (url === "/users/me/limits") {
          if (who === "primary" && primaryMode === "exhausted_402") {
            return { data: { data: { limits: { maxMonthlyUsageUsd: 5 }, current: { monthlyUsageUsd: 4.98 } } } };
          }
          if (who === "secondary" && secondaryMode === "exhausted") {
            return { data: { data: { limits: { maxMonthlyUsageUsd: 5 }, current: { monthlyUsageUsd: 4.99 } } } };
          }
          return { data: { data: { limits: { maxMonthlyUsageUsd: 5 }, current: { monthlyUsageUsd: 0.5 } } } };
        }
        if (url === "/actor-runs/run_dup_check") {
          // Simulate transient 429 during polling on same runId -> MUST backoff & resume WITHOUT creating duplicate run
          if (primaryRateLimitFailCount === 0) {
            primaryRateLimitFailCount += 1;
            const err = new Error("Rate limit exceeded");
            err.response = { status: 429, headers: { "retry-after": "1" }, data: { error: { type: "rate-limit-exceeded", message: "Slow down" } } };
            throw err;
          }
          return { data: { data: { id: "run_dup_check", status: "SUCCEEDED", defaultDatasetId: "ds_dup_check" } } };
        }
        if (url === "/datasets/ds_dup_check/items") {
          return { data: [{ code: "DupReel1", metrics: { ig_play_count: 81818 } }] };
        }
        if (url.startsWith("/actor-runs/")) {
          return { data: { data: { id: "run_sec_1", status: "SUCCEEDED", defaultDatasetId: "ds_sec_1" } } };
        }
        if (url === "/datasets/ds_sec_1/items") {
          return { data: [{ code: "SecReel1", metrics: { ig_play_count: 55221 } }] };
        }
        throw new Error(`Unexpected GET ${url}`);
      },
      async post(url, body, config = {}) {
        const tok = config?.params?.token;
        const who = tok === "apify_api_SECRET_PRIMARY_111" ? "primary" : "secondary";
        callLog.push(`POST ${url} [${who}]`);
        postRunCount += 1;

        if (who === "primary" && primaryMode === "feature_disabled") {
          const err = new Error(`HTTP 403 for token=${tok}`);
          err.response = {
            status: 403,
            data: { error: { type: "platform-feature-disabled", message: "Actor run feature disabled on free quota" } },
          };
          throw err;
        }
        if (who === "primary" && primaryMode === "invalid_401") {
          const err = new Error(`Invalid token ${tok}`);
          err.response = {
            status: 401,
            data: { error: { type: "user-or-token-not-found", message: "Authentication token is not valid" } },
          };
          throw err;
        }
        if (who === "primary" && primaryMode === "rate_limit_then_ok") {
          if (primaryRateLimitFailCount === 0) {
            primaryRateLimitFailCount += 1;
            const err = new Error("Too many requests");
            err.response = {
              status: 429,
              headers: { "retry-after": "2" },
              data: { error: { type: "rate-limit", message: "Rate limit exceeded" } },
            };
            throw err;
          }
          return { data: { data: { id: "run_dup_check", status: "RUNNING", defaultDatasetId: "ds_dup_check" } } };
        }

        return { data: { data: { id: "run_sec_1", status: "SUCCEEDED", defaultDatasetId: "ds_sec_1" } } };
      },
    },
  });

  // Scenario A: Primary hits HTTP 403 platform-feature-disabled -> auto-rotates to secondary and succeeds
  const runA = await mgr.runActorBatch({
    input: { urls: ["https://instagram.com/reel/SecReel1/"] },
    pollIntervalMs: 0,
  });
  assert.equal(runA.tokenLabel, "secondary");
  assert.equal(runA.items[0].metrics.ig_play_count, 55221);

  // Scenario B: Subsequent call within 30m cooldown skips disabled primary immediately (0 calls to primary!)
  callLog.length = 0;
  const runB = await mgr.runActorBatch({
    input: { urls: ["https://instagram.com/reel/SecReel1/"] },
    pollIntervalMs: 0,
  });
  assert.equal(runB.tokenLabel, "secondary");
  assert.equal(
    callLog.some((entry) => entry.includes("[primary]")),
    false,
    "Disabled primary must be skipped cleanly until recheck interval expires"
  );

  // Scenario C: Recheck interval passes -> HTTP 429 rate-limit uses backoff and SUCCEEDS on primary + poll 429 retries SAME runId without duplicate Actor start!
  fakeNow += 31 * 60 * 1000;
  primaryMode = "rate_limit_then_ok";
  primaryRateLimitFailCount = 0;
  postRunCount = 0;
  sleepCalls.length = 0;
  const runC = await mgr.runActorBatch({
    input: { urls: ["https://instagram.com/reel/DupReel1/"] },
    pollIntervalMs: 0,
    rateLimitBackoffMs: 100,
  });
  assert.equal(runC.tokenLabel, "primary", "429 throttling must NOT falsely mark primary exhausted");
  assert.equal(runC.items[0].metrics.ig_play_count, 81818);
  assert.equal(postRunCount, 2, "2 POST calls total (1 initial 429 + 1 retry), ZERO duplicate runs after runId existed during poll");
  assert.ok(sleepCalls.includes(2000) || sleepCalls.length >= 1, "Rate-limit backoff applied");

  // Scenario D: Expired/invalid 401 token marks primary invalid separately and switches cleanly without leaking token
  mgr.clearHealthState();
  primaryMode = "invalid_401";
  const metaSvc = new MetaApiService({ apifyManager: mgr, publicHttpClient: { async get() { return { data: "" }; } } });
  const diagInvalid = await metaSvc.inspectCredentials();
  assert.equal(diagInvalid.apify.accounts[0].status, "healthy");
  const runD = await metaSvc.fetchInstagramReelsViaApify([{ shortcode: "SecReel1" }], { pollIntervalMs: 0 });
  assert.equal(runD.tokenLabel, "secondary");
  assert.equal(runD.resultsByShortcode.get("SecReel1").views, 55221);
  const diagAfter401 = await mgr.getDiagnostics();
  assert.equal(diagAfter401.accounts[0].status, "invalid");
  assert.equal(diagAfter401.accounts[0].errorCode, "APIFY_TOKEN_INVALID");
  const serializedAll = JSON.stringify(diagAfter401);
  assert.equal(serializedAll.includes("apify_api_SECRET_PRIMARY_111"), false);
  assert.equal(serializedAll.includes("apify_api_SECRET_SECONDARY_222"), false);

  // Scenario E: Both tokens exhausted/unavailable -> clean failure with no secret exposure
  mgr.clearHealthState();
  primaryMode = "exhausted_402";
  secondaryMode = "exhausted";
  const failedBatch = await metaSvc.fetchInstagramReelsViaApify([{ shortcode: "SecReel1" }], { pollIntervalMs: 0 });
  assert.equal(failedBatch.resultsByShortcode.size, 0);
  assert.equal(failedBatch.errorCode, "APIFY_CREDITS_EXHAUSTED");
  assert.match(failedBatch.reason, /primary.*secondary/i);
  assert.equal(failedBatch.reason.includes("apify_api_SECRET"), false);

  // Scenario F: Shared account detection stops redundant credit failover when two tokens share same userId
  mgr.clearHealthState();
  primaryMode = "feature_disabled";
  secondaryMode = "shared_account";
  const sharedRun = await mgr.runActorBatch({
    input: { urls: ["https://instagram.com/reel/SecReel1/"] },
    pollIntervalMs: 0,
  }).catch((e) => e);
  // Pre-seed shared IDs via diagnostics first, then verify exhaustion propagates across shared account
  assert.equal(sharedRun.tokenLabel, "secondary"); // Before IDs cached, POST tries secondary
  mgr.clearHealthState();
  const sharedDiag = await mgr.getDiagnostics();
  assert.equal(sharedDiag.accounts[1].sharesAccountWith, "primary");
  primaryMode = "feature_disabled";
  const propagatedErr = await mgr
    .runActorBatch({ input: { urls: ["https://instagram.com/reel/SecReel1/"] }, pollIntervalMs: 0 })
    .catch((e) => e);
  assert.equal(propagatedErr instanceof Error, true);
  assert.equal(propagatedErr.code, "APIFY_PLATFORM_FEATURE_DISABLED");
  assert.match(propagatedErr.message, /shares.*account|secondary skipped/i);

  // Verify sanitizeApifyText redacts URL query params & bearer secrets
  const redacted = sanitizeApifyText(
    "Error calling ?token=apify_api_SECRET_PRIMARY_111 with Bearer xyz123",
    [{ label: "primary", token: "apify_api_SECRET_PRIMARY_111" }]
  );
  assert.equal(redacted.includes("apify_api_SECRET_PRIMARY_111"), false);
  assert.equal(redacted.includes("xyz123"), false);
});

test("Instagram /share/ URLs normalize, resolve canonical URLs via redirect or Apify token fallback, enter queue & worker, preserve original URL, and classify temporary errors without INVALID_INSTAGRAM_URL", async () => {
  // 1) URL normalization checks across share, standard /p/, /reel/, /tv/, Facebook, and invalid paths
  const shareNorm = normalizeSocialUrl("https://www.instagram.com/share/BAWDI_9n9I?utm_source=ig_web_copy_link");
  assert.equal(shareNorm.isValid, true);
  assert.equal(shareNorm.platform, "Instagram");
  assert.equal(shareNorm.normalizedUrl, "https://instagram.com/share/BAWDI_9n9I/");
  assert.equal(shareNorm.isShareUrl, true);
  assert.equal(shareNorm.shareCode, "BAWDI_9n9I");
  assert.equal(shareNorm.pagePostId, "", "Must never assume share code equals post shortcode");
  assert.equal(extractInstagramShortcode("https://www.instagram.com/share/BAWDI_9n9I"), null);
  assert.equal(isInstagramShareUrl("https://www.instagram.com/share/BAWDI_9n9I"), true);
  assert.deepEqual(extractInstagramShareCode("https://www.instagram.com/share/reel/AbCd123/"), {
    shareCode: "AbCd123",
    hintedCategory: "Reel",
  });

  const stdPostNorm = normalizeSocialUrl("https://www.instagram.com/p/StdPost3/");
  assert.equal(stdPostNorm.isValid, true);
  assert.equal(stdPostNorm.isShareUrl, false);
  assert.equal(stdPostNorm.pagePostId, "StdPost3");

  const stdReelNorm = normalizeSocialUrl("https://www.instagram.com/reel/StdReel4/");
  assert.equal(stdReelNorm.isValid, true);
  assert.equal(stdReelNorm.inferredCategory, "Reel");
  assert.equal(stdReelNorm.pagePostId, "StdReel4");

  const emptyShareInvalid = normalizeSocialUrl("https://www.instagram.com/share/");
  assert.equal(emptyShareInvalid.isValid, false);
  assert.equal(emptyShareInvalid.errorCode, "INVALID_INSTAGRAM_URL");

  const exploreInvalid = normalizeSocialUrl("https://www.instagram.com/explore/");
  assert.equal(exploreInvalid.isValid, false);
  assert.equal(exploreInvalid.errorCode, "INVALID_INSTAGRAM_URL");

  const fbPreserved = normalizeSocialUrl("https://www.facebook.com/share/r/FbReelShare1/");
  assert.equal(fbPreserved.isValid, true);
  assert.equal(fbPreserved.platform, "Facebook");
  assert.equal(fbPreserved.inferredCategory, "Reel");

  // 2) End-to-end submitImport queue + worker processing with MetaApiService & Apify token rotation
  let apifyPrimaryFailedOnDisabled = false;
  let allowShareApify = true;

  const mockApifyHttp = {
    async get(url, config = {}) {
      const tok = config?.params?.token;
      if (url === "/users/me") {
        return { data: { data: { id: tok === "prim_tok" ? "u_prim" : "u_sec" } } };
      }
      if (url === "/users/me/limits") {
        return {
          data: {
            data: {
              limits: { maxMonthlyUsageUsd: 5 },
              current: { monthlyUsageUsd: allowShareApify ? 0.5 : 4.99 },
            },
          },
        };
      }
      if (url === "/datasets/ds_share_reel/items") {
        return {
          data: [
            {
              code: "RealReelShort2",
              url: "https://www.instagram.com/reel/RealReelShort2/",
              product_type: "clips",
              caption: "Resolved Reel via Apify",
              user: { username: "apifycreator" },
              metrics: { ig_play_count: 74200, like_count: 900, comment_count: 44 },
            },
          ],
        };
      }
      throw new Error(`Unexpected Apify GET ${url}`);
    },
    async post(url, body, config = {}) {
      const tok = config?.params?.token;
      if (tok === "prim_tok") {
        apifyPrimaryFailedOnDisabled = true;
        const err = new Error("Forbidden platform feature");
        err.response = {
          status: 403,
          data: { error: { type: "platform-feature-disabled", message: "Feature disabled on primary" } },
        };
        throw err;
      }
      if (body?.urls?.[0]?.includes("REEL_SHARE_2")) {
        return {
          data: { data: { id: "run_share_reel", status: "SUCCEEDED", defaultDatasetId: "ds_share_reel" } },
        };
      }
      return {
        data: { data: { id: "run_share_empty", status: "SUCCEEDED", defaultDatasetId: "ds_empty" } },
      };
    },
  };

  const mockPublicHttp = {
    async get(url) {
      if (url.includes("/share/BAWDI_9n9I")) {
        return {
          status: 200,
          request: { res: { responseUrl: "https://www.instagram.com/p/DgohpEfIrdn/" } },
          headers: {},
          data: `<html><head>
            <link rel="canonical" href="https://www.instagram.com/p/DgohpEfIrdn/" />
            <meta property="og:url" content="https://www.instagram.com/p/DgohpEfIrdn/" />
          </head></html>`,
        };
      }
      if (url.includes("/p/DgohpEfIrdn/")) {
        return {
          status: 200,
          data: `<html><head>
            <meta property="og:title" content="The CSR Journal on Instagram: &quot;Windows XP Bliss&quot;" />
            <meta property="og:description" content="2,549 likes, 212 comments - thecsrjournal on December 6, 2026: &quot;Iconic wallpaper&quot;" />
          </head></html>`,
        };
      }
      if (url.includes("/share/REEL_SHARE_2")) {
        const err = new Error("HTTP 403");
        err.response = { status: 403 };
        throw err;
      }
      if (url.includes("/reel/RealReelShort2/")) {
        // Trigger partial/unavailable public HTML so merged Apify fallback supplies complete Reel metrics cleanly
        return { status: 200, data: "<html><title>Instagram</title></html>" };
      }
      if (url.includes("/p/StdPost3/")) {
        return {
          status: 200,
          data: `<html><head><meta property="og:description" content="120 likes, 8 comments - stduser on Dec 1, 2026: &quot;Hello&quot;" /></head></html>`,
        };
      }
      if (url.includes("/reel/StdReel4/")) {
        return {
          status: 200,
          data: `<html><head><meta property="og:description" content="500 likes, 25 comments - reelcreator on Dec 2, 2026: &quot;Reel caption&quot;" /></head></html>`,
        };
      }
      if (url.includes("/reelcreator/reels/")) {
        return {
          status: 200,
          data: `<html><script type="application/json">{"require":[["x",[{"code":"StdReel4","play_count":12800}]]]}</script></html>`,
        };
      }
      if (url.includes("/share/TEMP_BLOCKED_5")) {
        const err = new Error("HTTP 429");
        err.response = { status: 429 };
        throw err;
      }
      if (url.includes("/share/LOGIN_WALL_6")) {
        return {
          status: 200,
          request: { res: { responseUrl: "https://www.instagram.com/accounts/login/" } },
          data: "<html><form action=\"/accounts/login/\"></form></html>",
        };
      }
      return { status: 404, data: "" };
    },
  };

  const realShareMeta = new MetaApiService({
    publicHttpClient: mockPublicHttp,
    apifyHttpClient: mockApifyHttp,
    apifyTokens: [
      { label: "primary", envName: "APIFY_TOKEN", token: "prim_tok" },
      { label: "secondary", envName: "APIFY_TOKEN_2", token: "sec_tok" },
    ],
  });
  // Disable Meta Graph API so this exercises live share redirect + public/Apify path cleanly
  realShareMeta.getAccessToken = () => "";

  const envCtx = createTestEnvironment(realShareMeta);
  const client = await envCtx.reportService.createClient({
    name: "Share URL Test Client",
    industry: "Media",
  });
  const report = await envCtx.reportService.createReport(client.id, {
    title: "Share URL Import Queue Report",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
  });

  // Ensure direct login wall returns retryable IG_SHARE_LOGIN_REQUIRED (never INVALID_INSTAGRAM_URL)
  await assert.rejects(
    () =>
      realShareMeta.resolveInstagramShareUrl("https://instagram.com/share/LOGIN_WALL_6/", {
        allowApifyFallback: false,
      }),
    (err) => err.code === "IG_SHARE_LOGIN_REQUIRED" && err.retryable === true
  );

  // Enqueue mixed batch through real importService.submitImport
  const submitted = await envCtx.importService.submitImport({
    clientId: client.id,
    reportId: report.id,
    sourceType: "bulk_paste",
    rows: [
      { rowIndex: 1, url: "https://www.instagram.com/share/BAWDI_9n9I" },
      { rowIndex: 2, url: "https://www.instagram.com/share/REEL_SHARE_2" },
      { rowIndex: 3, url: "https://www.instagram.com/p/StdPost3/" },
      { rowIndex: 4, url: "https://www.instagram.com/reel/StdReel4/" },
      { rowIndex: 5, url: "https://www.instagram.com/share/TEMP_BLOCKED_5" },
      { rowIndex: 6, url: "https://www.instagram.com/share/" },
    ],
  });

  // Five valid URLs (including 3 /share/ URLs + /p/ + /reel/) entered the queue; empty /share/ failed upfront
  assert.equal(submitted.total, 6);
  assert.equal(submitted.pending, 5);
  assert.equal(submitted.upfrontFailed, 1);

  const queuedItems = await envCtx.models.ImportJobItem.find({ jobId: submitted._id }).lean();
  assert.equal(queuedItems.length, 5);
  assert.ok(queuedItems.some((qi) => qi.normalizedUrl === "https://instagram.com/share/BAWDI_9n9I/"));

  // Switch Apify mock quota to exhausted right after REEL_SHARE_2 resolves or test TEMP_BLOCKED_5 with rate limit:
  // Wait: run first batch, then check TEMP_BLOCKED_5 (which hits HTTP 429 then empty Apify dataset -> RATE_LIMITED!)
  await processImportJob(submitted.id, {
    ...envCtx.models,
    metaApiService: realShareMeta,
    concurrency: 1,
    batchSize: 10,
    delayMs: 0,
    maxRetries: 1,
    baseBackoffMs: 0,
  });

  const savedEntries = await envCtx.models.WorkEntry.find({ reportId: report.id }).lean();
  assert.equal(savedEntries.length, 4, "BAWDI_9n9I, REEL_SHARE_2, StdPost3, StdReel4 must all save cleanly");

  const shareStaticEntry = savedEntries.find(
    (e) => e.postUrl === "https://www.instagram.com/share/BAWDI_9n9I"
  );
  assert.ok(shareStaticEntry, "Original submitted share URL must be preserved on WorkEntry.postUrl");
  assert.equal(shareStaticEntry.normalizedUrl, "https://instagram.com/share/BAWDI_9n9I/");
  assert.equal(shareStaticEntry.canonicalUrl, "https://instagram.com/p/DgohpEfIrdn/");
  assert.equal(shareStaticEntry.pagePostId, "DgohpEfIrdn");
  assert.equal(shareStaticEntry.category, "Static Post");
  assert.equal(shareStaticEntry.likes, 2549);
  assert.equal(shareStaticEntry.comments, 212);
  assert.equal(shareStaticEntry.views, null);

  const shareReelEntry = savedEntries.find(
    (e) => e.postUrl === "https://www.instagram.com/share/REEL_SHARE_2"
  );
  assert.ok(shareReelEntry);
  assert.equal(apifyPrimaryFailedOnDisabled, true, "Primary token restriction triggered fallback to secondary");
  assert.equal(shareReelEntry.canonicalUrl, "https://instagram.com/reel/RealReelShort2/");
  assert.equal(shareReelEntry.pagePostId, "RealReelShort2");
  assert.equal(shareReelEntry.category, "Reel");
  assert.equal(shareReelEntry.views, 74200);
  assert.equal(shareReelEntry.likes, 900);
  assert.equal(shareReelEntry.comments, 44);

  const stdReelEntry = savedEntries.find(
    (e) => e.postUrl === "https://www.instagram.com/reel/StdReel4/"
  );
  assert.equal(stdReelEntry.views, 12800);

  // Verify temporary 429 failure on /share/TEMP_BLOCKED_5 was NOT classified as INVALID_INSTAGRAM_URL
  const failedItems = await envCtx.models.FailedImportItem.find({ jobId: submitted._id }).lean();
  const tempFail = failedItems.find((f) => f.originalUrl.includes("TEMP_BLOCKED_5"));
  assert.ok(tempFail);
  assert.equal(tempFail.errorCode, "RATE_LIMITED");
  assert.equal(tempFail.retryable, true);

  const invalidShareFail = failedItems.find((f) => f.originalUrl === "https://www.instagram.com/share/");
  assert.ok(invalidShareFail);
  assert.equal(invalidShareFail.errorCode, "INVALID_INSTAGRAM_URL");
  assert.equal(invalidShareFail.retryable, false);

  // Verify duplicate detection works on re-submitting the original share link
  const dupSubmit = await envCtx.importService.submitImport({
    clientId: client.id,
    reportId: report.id,
    sourceType: "single_link",
    rows: [{ rowIndex: 1, url: "https://www.instagram.com/share/BAWDI_9n9I" }],
  });
  assert.equal(dupSubmit.duplicate, 1);
  assert.equal(dupSubmit.pending, 0);
});



