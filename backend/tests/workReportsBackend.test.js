import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import mongoose from "mongoose";
import XLSX from "xlsx";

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
import { parseSpreadsheetBuffer } from "../src/utils/fileParser.js";
import { normalizeSocialUrl } from "../src/utils/urlNormalizer.js";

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
      if ("$gte" in cond || "$lte" in cond) {
        if ("$gte" in cond && !(docVal >= cond.$gte)) return false;
        if ("$lte" in cond && !(docVal <= cond.$lte)) return false;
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
        _id: new mongoose.Types.ObjectId(),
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
              } else if (expr.$sum?.$cond) {
                const [cond, tVal, fVal] = expr.$sum.$cond;
                if (cond.$eq) {
                  const [field, target] = cond.$eq;
                  const fname = field.slice(1);
                  row[accKey] = grp._items.reduce(
                    (sum, item) => sum + (item[fname] === target ? tVal : fVal),
                    0
                  );
                } else if (cond.$ne) {
                  const [field, target] = cond.$ne;
                  const fname = field.slice(1);
                  row[accKey] = grp._items.reduce(
                    (sum, item) => sum + ((item[fname] ?? null) !== target ? tVal : fVal),
                    0
                  );
                }
              } else if (expr.$sum?.$ifNull) {
                const [field, fallback] = expr.$sum.$ifNull;
                const fname = field.slice(1);
                row[accKey] = grp._items.reduce(
                  (sum, item) => sum + (item[fname] ?? fallback),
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

function createTestEnvironment(metaFetcherOverride = null) {
  const models = {
    Client: createMemoryModel("Client"),
    Report: createMemoryModel("Report", [["publicToken"]]),
    ClientPreviewToken: createMemoryModel("ClientPreviewToken", [["token"]]),
    WorkEntry: createMemoryModel("WorkEntry", [["reportId", "normalizedUrl"]]),
    ImportJob: createMemoryModel("ImportJob"),
    ImportJobItem: createMemoryModel("ImportJobItem"),
    FailedImportItem: createMemoryModel("FailedImportItem"),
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

  const reportService = createReportService(models);
  const importService = createImportService({
    ...models,
    enqueueImportJob: async (jobId) => {
      enqueuedJobIds.push(String(jobId));
    },
    maxUrls: 20000,
  });

  const app = createApp({ reportService, importService });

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
