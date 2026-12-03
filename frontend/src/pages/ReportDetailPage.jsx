import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, Plus } from "lucide-react";
import {
  clientsApi,
  importsApi,
  IS_MOCK_MODE,
  reportsApi,
} from "../api/api";
import { AddWorkModal } from "../components/AddWorkModal";
import { AppLayout } from "../components/AppLayout";
import { EditTotalsModal } from "../components/EditTotalsModal";
import { ImportProgressPanel } from "../components/ImportProgressPanel";
import { RenameReportModal } from "../components/RenameReportModal";
import { ReportCard } from "../components/ReportCard";
import { WorkEntriesTable } from "../components/WorkEntriesTable";
import { useToast } from "../hooks/useToast";
import { useAuth } from "../hooks/useAuth";
import {
  copyClientReportLink,
  openClientPreviewTab,
} from "../utils/reportActions";

export function ReportDetailPage() {
  const { clientId, reportId } = useParams();
  const { showToast } = useToast();
  const { user } = useAuth();
  const isSuperAdmin = user?.role === "super_admin";
  const routeKey = `${clientId}:${reportId}`;

  const [loadedKey, setLoadedKey] = useState(null);
  const [client, setClient] = useState(null);
  const [report, setReport] = useState(null);
  const [activeJob, setActiveJob] = useState(null);
  const [failuresData, setFailuresData] = useState(null);
  const [loadingFailures, setLoadingFailures] = useState(false);
  const [error, setError] = useState("");

  // Daily Work pagination & filter state (server-backed)
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [category, setCategory] = useState("All");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const entriesQueryKey = `${routeKey}:${page}:${pageSize}:${category}:${debouncedSearch}`;
  const [entriesState, setEntriesState] = useState({
    entries: [],
    pagination: { page: 1, limit: 10, total: 0, totalPages: 1 },
    counts: { all: 0, reel: 0, staticPost: 0 },
    loadedQueryKey: null,
    manualLoading: false,
  });

  const [renameOpen, setRenameOpen] = useState(false);
  const [addWorkOpen, setAddWorkOpen] = useState(false);
  const [editTotalsOpen, setEditTotalsOpen] = useState(false);
  const [refreshingEntryId, setRefreshingEntryId] = useState(null);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshProgress, setRefreshProgress] = useState(null);

  const lastSuccessfulCountRef = useRef(0);
  const refreshCancelRef = useRef(false);
  const loading = loadedKey !== routeKey;
  const isEntriesLoading =
    entriesState.manualLoading ||
    (loadedKey === routeKey && entriesState.loadedQueryKey !== entriesQueryKey);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const refreshReportMetadata = useCallback(async () => {
    try {
      const updatedReport = await reportsApi.getById(clientId, reportId);
      setReport(updatedReport);
    } catch {
      // Keep existing report metadata on transient error
    }
  }, [clientId, reportId]);

  const fetchPaginatedEntries = useCallback(
    async (targetPage = page) => {
      setEntriesState((prev) => ({ ...prev, manualLoading: true }));
      const targetQueryKey = `${routeKey}:${targetPage}:${pageSize}:${category}:${debouncedSearch}`;
      try {
        const res = await reportsApi.getEntries(clientId, reportId, {
          page: targetPage,
          limit: pageSize,
          category,
          search: debouncedSearch,
        });
        setEntriesState({
          entries: res.entries || [],
          pagination: res.pagination || {
            page: targetPage,
            limit: pageSize,
            total: 0,
            totalPages: 1,
          },
          counts: res.counts || { all: 0, reel: 0, staticPost: 0 },
          loadedQueryKey: targetQueryKey,
          manualLoading: false,
        });
      } catch (err) {
        setEntriesState((prev) => ({ ...prev, manualLoading: false }));
        showToast("Failed to load daily work entries", "error", err.message);
      }
    },
    [routeKey, clientId, reportId, page, pageSize, category, debouncedSearch, showToast]
  );

  // Load client, report metadata, and recent import job on route change
  useEffect(() => {
    let active = true;
    Promise.all([
      clientsApi.getById(clientId),
      reportsApi.getById(clientId, reportId),
      importsApi.listJobs(clientId, reportId).catch(() => []),
    ])
      .then(([clientData, reportData, jobsList]) => {
        if (!active) return;
        setClient(clientData);
        setReport(reportData);
        const latestJob = jobsList?.[0] || null;
        setActiveJob(latestJob);
        lastSuccessfulCountRef.current = latestJob?.successful || 0;
        setFailuresData(null);
        setPage(1);
        setCategory("All");
        setSearchInput("");
        setDebouncedSearch("");
        setError("");
        setLoadedKey(routeKey);
      })
      .catch((err) => {
        if (!active) return;
        setClient(null);
        setReport(null);
        setActiveJob(null);
        setError(err.message || "Failed to load report.");
        setLoadedKey(routeKey);
      });
    return () => {
      active = false;
      refreshCancelRef.current = true;
    };
  }, [clientId, reportId, routeKey]);

  // Fetch paginated entries whenever route, page, pageSize, category, or debouncedSearch changes
  useEffect(() => {
    if (loadedKey !== routeKey) return;
    let active = true;

    reportsApi
      .getEntries(clientId, reportId, {
        page,
        limit: pageSize,
        category,
        search: debouncedSearch,
      })
      .then((res) => {
        if (!active) return;
        setEntriesState({
          entries: res.entries || [],
          pagination: res.pagination || {
            page,
            limit: pageSize,
            total: 0,
            totalPages: 1,
          },
          counts: res.counts || { all: 0, reel: 0, staticPost: 0 },
          loadedQueryKey: entriesQueryKey,
          manualLoading: false,
        });
      })
      .catch((err) => {
        if (!active) return;
        setEntriesState((prev) => ({
          ...prev,
          loadedQueryKey: entriesQueryKey,
          manualLoading: false,
        }));
        showToast("Failed to load daily work entries", "error", err.message);
      });

    return () => {
      active = false;
    };
  }, [
    loadedKey,
    routeKey,
    entriesQueryKey,
    clientId,
    reportId,
    page,
    pageSize,
    category,
    debouncedSearch,
    showToast,
  ]);

  // Poll job status while queued or processing and refresh current page incrementally
  const activeJobId = activeJob?.id;
  const activeJobStatus = activeJob?.status;

  useEffect(() => {
    if (
      !activeJobId ||
      (activeJobStatus !== "queued" && activeJobStatus !== "processing")
    ) {
      return undefined;
    }

    let cancelled = false;
    const interval = window.setInterval(async () => {
      try {
        const updatedJob = await importsApi.getJob(
          clientId,
          reportId,
          activeJobId
        );
        if (cancelled || !updatedJob) return;

        setActiveJob(updatedJob);

        const finishedNow =
          updatedJob.status !== "queued" && updatedJob.status !== "processing";
        if (
          (updatedJob.successful || 0) > lastSuccessfulCountRef.current ||
          finishedNow
        ) {
          lastSuccessfulCountRef.current = updatedJob.successful || 0;
          await Promise.all([refreshReportMetadata(), fetchPaginatedEntries()]);
        }

        if (finishedNow && updatedJob.failed > 0) {
          const failRes = await importsApi.getFailures(
            clientId,
            reportId,
            updatedJob.id
          );
          if (!cancelled) setFailuresData(failRes);
        }
      } catch {
        // Keep polling gracefully on transient hiccups
      }
    }, 1500);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [
    activeJobId,
    activeJobStatus,
    clientId,
    reportId,
    refreshReportMetadata,
    fetchPaginatedEntries,
  ]);

  function handleCategoryChange(nextCategory) {
    setCategory(nextCategory);
    setPage(1);
  }

  function handleSearchChange(nextSearch) {
    setSearchInput(nextSearch);
    setPage(1);
  }

  function handlePageSizeChange(nextSize) {
    setPageSize(nextSize);
    setPage(1);
  }

  async function handleRename(_, newTitle) {
    const updated = await reportsApi.rename(clientId, report.id, newTitle);
    setReport((prev) => ({ ...prev, ...updated }));
    showToast("Report renamed", "success", updated.title);
  }

  async function handleTogglePublish() {
    try {
      const updated = await reportsApi.togglePublish(clientId, report.id);
      setReport((prev) => ({ ...prev, ...updated }));
      showToast(
        updated.status === "Published"
          ? "Report published"
          : "Report moved to Draft",
        "success"
      );
    } catch (err) {
      showToast("Could not update publish status", "error", err.message);
    }
  }

  async function handleCopyLink() {
    if (!report) return;
    try {
      const url = await copyClientReportLink(report.publicToken);
      showToast("Client link copied", "success", url);
    } catch {
      showToast("Could not copy link", "error");
    }
  }

  async function handleNewLink() {
    if (!report) return;
    try {
      const updated = await reportsApi.regenerateToken(clientId, report.id);
      setReport((prev) => ({ ...prev, ...updated }));
      showToast(
        "New client link generated",
        "info",
        `Token: ${updated.publicToken}`
      );
    } catch (err) {
      showToast("Failed to generate new link", "error", err.message);
    }
  }

  async function handleSubmitImport(importRequest) {
    let job;
    if (importRequest.mode === "file") {
      const formData = new FormData();
      formData.append("file", importRequest.file);
      formData.append("defaultDate", importRequest.defaultDate || "");
      formData.append("defaultCategory", importRequest.defaultCategory || "Reel");
      formData.append("defaultStatus", importRequest.defaultStatus || "Published");
      job = await importsApi.submitFile(clientId, report.id, formData);
    } else {
      job = await importsApi.submitJson(clientId, report.id, {
        ...(importRequest.mode === "one_link"
          ? { url: importRequest.url }
          : { urlsText: importRequest.urlsText }),
        defaultDate: importRequest.defaultDate,
        defaultCategory: importRequest.defaultCategory,
        defaultStatus: importRequest.defaultStatus,
      });
    }

    setActiveJob(job);
    lastSuccessfulCountRef.current = job.successful || 0;
    setFailuresData(null);
    await Promise.all([refreshReportMetadata(), fetchPaginatedEntries(1)]);
    setPage(1);

    showToast(
      job.status === "queued" || job.status === "processing"
        ? "Import job queued"
        : "Import processed",
      "info",
      `Job ${job.id} (${job.total} URL${job.total === 1 ? "" : "s"})`
    );
  }

  async function handleInspectFailures(jobId) {
    setLoadingFailures(true);
    try {
      const data = await importsApi.getFailures(clientId, reportId, jobId);
      setFailuresData(data);
    } catch (err) {
      showToast("Could not load failed items", "error", err.message);
    } finally {
      setLoadingFailures(false);
    }
  }

  async function handleRetryFailures(jobId) {
    try {
      const res = await importsApi.retryFailures(clientId, reportId, jobId);
      setActiveJob(res.job);
      setFailuresData(null);
      showToast(`Retrying ${res.retriedCount} eligible URL(s)`, "info");
    } catch (err) {
      showToast("Retry unavailable", "error", err.message);
    }
  }

  async function handleCancelJob(jobId) {
    try {
      const updated = await importsApi.cancelJob(clientId, reportId, jobId);
      setActiveJob(updated);
      showToast("Import cancelled", "info");
    } catch (err) {
      showToast("Failed to cancel import", "error", err.message);
    }
  }

  async function handleRefreshJob(jobId) {
    try {
      const updated = await importsApi.getJob(clientId, reportId, jobId);
      setActiveJob(updated);
      await Promise.all([refreshReportMetadata(), fetchPaginatedEntries()]);
    } catch (err) {
      showToast("Failed to refresh job", "error", err.message);
    }
  }

  async function handleDeleteSelected(entryIds) {
    try {
      await reportsApi.deleteEntries(clientId, report.id, entryIds);
      const remainingOnPage = entriesState.entries.length - entryIds.length;
      const nextPage = remainingOnPage <= 0 && page > 1 ? page - 1 : page;
      if (nextPage !== page) setPage(nextPage);
      await Promise.all([
        refreshReportMetadata(),
        fetchPaginatedEntries(nextPage),
      ]);
      showToast(
        `Removed ${entryIds.length} deliverable${entryIds.length === 1 ? "" : "s"}`,
        "info"
      );
    } catch (err) {
      showToast("Failed to remove entries", "error", err.message);
    }
  }

  async function handleSaveReportTotals(targetReport, totalsPayload) {
    const updated = await reportsApi.updateTotals(
      clientId,
      targetReport.id,
      totalsPayload
    );
    setReport((prev) => ({ ...prev, ...updated }));
    showToast("Totals updated", "success", "Report summary totals updated.");
  }

  async function handleRefreshEntry(entry) {
    if (!entry?.id || refreshingEntryId || refreshingAll) return;
    setRefreshingEntryId(entry.id);
    try {
      const res = await reportsApi.refreshEntryMetrics(
        clientId,
        reportId,
        entry.id
      );
      if (res.entry) {
        setEntriesState((prev) => ({
          ...prev,
          entries: prev.entries.map((item) =>
            item.id === res.entry.id ? res.entry : item
          ),
        }));
      }
      if (res.report) {
        setReport((prev) => ({ ...prev, ...res.report }));
      }
      if (res.refreshed) {
        showToast(
          "Views & metrics refreshed",
          "success",
          res.entry?.category === "Reel" && typeof res.entry?.views === "number"
            ? `${res.entry.page || res.entry.pagePostId}: ${res.entry.views.toLocaleString("en-US")} views`
            : `${res.entry?.page || res.entry?.pagePostId || "Deliverable"} updated from ${res.entry?.dataSource || "source"}.`
        );
      } else {
        showToast(
          "Could not refresh metrics",
          "error",
          res.message || "Existing metrics were preserved."
        );
      }
    } catch (err) {
      showToast("Failed to refresh metrics", "error", err.message);
    } finally {
      setRefreshingEntryId(null);
    }
  }

  async function handleRefreshAllEligible() {
    if (refreshingAll || refreshingEntryId) return;
    refreshCancelRef.current = false;
    setRefreshingAll(true);
    setRefreshProgress({ processed: 0, totalEligible: null });

    let afterId = null;
    let hasMore = true;
    let totalProcessed = 0;
    let totalUpdated = 0;
    let totalUnavailable = 0;
    let totalFailed = 0;
    let totalEligible = null;
    let latestRemaining = 0;

    try {
      while (hasMore && !refreshCancelRef.current) {
        const res = await reportsApi.refreshEligibleMetrics(
          clientId,
          reportId,
          {
            category: category === "All" ? "Reel" : category,
            limit: 25,
            afterId,
          }
        );

        if (Array.isArray(res.entries) && res.entries.length > 0) {
          const updatedMap = new Map(res.entries.map((item) => [item.id, item]));
          setEntriesState((prev) => ({
            ...prev,
            entries: prev.entries.map((item) => updatedMap.get(item.id) || item),
          }));
        }
        if (res.report) {
          setReport((prev) => ({ ...prev, ...res.report }));
        }

        totalProcessed += res.processed || 0;
        totalUpdated += res.updatedCount || 0;
        totalUnavailable += res.unavailableCount || 0;
        totalFailed += res.failedCount || 0;
        if (typeof res.totalEligible === "number") {
          totalEligible = res.totalEligible;
        }
        if (typeof res.remainingEligible === "number") {
          latestRemaining = res.remainingEligible;
        }

        setRefreshProgress({
          processed: totalProcessed,
          totalEligible,
        });

        hasMore = Boolean(res.hasMore && res.nextAfterId);
        afterId = res.nextAfterId || null;

        if (!res.processed) break;
        if (hasMore && !refreshCancelRef.current) {
          await new Promise((resolve) => window.setTimeout(resolve, 150));
        }
      }

      const stoppedEarly = refreshCancelRef.current;
      showToast(
        stoppedEarly ? "Views refresh stopped" : "Views refresh completed",
        totalFailed > 0 && totalUpdated === 0 ? "info" : "success",
        `Processed ${totalProcessed.toLocaleString("en-US")}: ${totalUpdated.toLocaleString("en-US")} with Views, ${totalUnavailable.toLocaleString("en-US")} unavailable on platform, ${totalFailed.toLocaleString("en-US")} failed (${latestRemaining.toLocaleString("en-US")} Reels still without Views).`
      );
    } catch (err) {
      showToast("Batch refresh failed", "error", err.message);
    } finally {
      setRefreshingAll(false);
      setRefreshProgress(null);
      refreshCancelRef.current = false;
    }
  }

  async function handleServerExport(filters) {
    try {
      const blob = await reportsApi.exportEntriesCsv(clientId, reportId, filters);
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${client.name.toLowerCase().replace(/\s+/g, "-")}-${report.id}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast("CSV exported", "success");
    } catch (err) {
      showToast("CSV export failed", "error", err.message);
    }
  }

  function handleOpenAction() {
    const section = document.getElementById("daily-work");
    if (section) {
      section.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  return (
    <AppLayout
      breadcrumbs={[
        { label: client?.name || "Client", to: `/clients/${clientId}` },
        { label: report?.title || "Work Report" },
      ]}
      headerActions={
        report ? (
          <div className="flex items-center gap-2">
            <Link
              to={`/clients/${clientId}`}
              className="hidden items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 sm:inline-flex"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Client Reports
            </Link>
            <button
              type="button"
              onClick={() => setAddWorkOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Work
            </button>
          </div>
        ) : null
      }
    >
      {loading ? (
        <div className="space-y-4">
          <div className="h-48 animate-pulse rounded-xl border border-slate-200 bg-white" />
          <div className="h-72 animate-pulse rounded-xl border border-slate-200 bg-white" />
        </div>
      ) : error || !report || !client ? (
        <div className="rounded-xl border border-rose-200 bg-white p-8 text-center">
          <p className="text-sm font-semibold text-rose-700">
            {error || "Work report not found."}
          </p>
          <Link
            to={`/clients/${clientId}`}
            className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white"
          >
            <ArrowLeft className="h-4 w-4" />
            Back to Client
          </Link>
        </div>
      ) : (
        <div className="space-y-6">
          <ReportCard
            report={report}
            clientName={client.name}
            onRename={() => setRenameOpen(true)}
            onTogglePublish={handleTogglePublish}
            onCopyLink={handleCopyLink}
            onPreviewClient={(rep) => openClientPreviewTab(rep.publicToken)}
            onNewLink={handleNewLink}
            onOpen={handleOpenAction}
            onEditTotals={isSuperAdmin ? () => setEditTotalsOpen(true) : null}
          />

          <ImportProgressPanel
            job={activeJob}
            failuresData={failuresData}
            loadingFailures={loadingFailures}
            onInspectFailures={handleInspectFailures}
            onRetryFailures={handleRetryFailures}
            onCancelJob={handleCancelJob}
            onRefreshJob={handleRefreshJob}
          />

          <WorkEntriesTable
            entries={entriesState.entries}
            editable
            loading={isEntriesLoading}
            pagination={entriesState.pagination}
            counts={entriesState.counts}
            category={category}
            search={searchInput}
            onCategoryChange={handleCategoryChange}
            onSearchChange={handleSearchChange}
            onPageChange={setPage}
            onPageSizeChange={handlePageSizeChange}
            exportFilename={`${client.name.toLowerCase().replace(/\s+/g, "-")}-${report.id}.csv`}
            onAddWork={() => setAddWorkOpen(true)}
            onDeleteSelected={handleDeleteSelected}
            onServerExport={!IS_MOCK_MODE ? handleServerExport : null}
            onRefreshEntry={isSuperAdmin ? handleRefreshEntry : null}
            onRefreshAll={isSuperAdmin ? handleRefreshAllEligible : null}
            onCancelRefreshAll={
              isSuperAdmin
                ? () => {
                    refreshCancelRef.current = true;
                  }
                : null
            }
            refreshingEntryId={refreshingEntryId}
            refreshingAll={refreshingAll}
            refreshProgress={refreshProgress}
            onExported={(count) =>
              showToast("CSV exported", "success", `${count} deliverables exported.`)
            }
          />
        </div>
      )}

      <RenameReportModal
        report={renameOpen ? report : null}
        onClose={() => setRenameOpen(false)}
        onSave={handleRename}
      />

      <AddWorkModal
        isOpen={addWorkOpen}
        onClose={() => setAddWorkOpen(false)}
        onSubmitImport={handleSubmitImport}
      />

      <EditTotalsModal
        report={editTotalsOpen ? report : null}
        onClose={() => setEditTotalsOpen(false)}
        onSave={handleSaveReportTotals}
      />
    </AppLayout>
  );
}
