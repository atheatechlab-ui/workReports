import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import {
  AlertCircle,
  Building2,
  Calendar,
  Download,
  Eye,
  FileBarChart2,
  Film,
  FilterX,
  FolderKanban,
  Heart,
  Image as ImageIcon,
  Layers,
  Loader2,
  MessageSquare,
  Printer,
  RefreshCw,
  ShieldCheck,
  UserCircle2,
} from "lucide-react";
import { IS_MOCK_MODE, publicReportsApi } from "../api/api";
import { ClientPostCard } from "../components/ClientPostCard";
import { StatCard } from "../components/StatCard";
import { StatusBadge } from "../components/StatusBadge";
import { useToast } from "../hooks/useToast";
import {
  calculateReportStats,
  exportEntriesToCsv,
  formatDate,
  formatDateTime,
  formatMetric,
  getInitials,
} from "../utils/formatters";

const BATCH_SIZE = 16;

const CATEGORY_TABS = [
  { id: "All", label: "All", Icon: Layers },
  { id: "Reel", label: "Reel", Icon: Film },
  { id: "Static Post", label: "Static Post", Icon: ImageIcon },
];

function appendUniqueEntries(existing = [], incoming = []) {
  const seen = new Set(existing.map((e) => e.key || e.postUrl || e.id));
  const merged = [...existing];
  for (const item of incoming) {
    const dedupKey = item.key || item.postUrl || item.id;
    if (!dedupKey || !seen.has(dedupKey)) {
      if (dedupKey) seen.add(dedupKey);
      merged.push(item);
    }
  }
  return merged;
}

export function ClientReportPreviewPage() {
  const { token } = useParams();
  const { showToast } = useToast();

  const [categoryFilter, setCategoryFilter] = useState("All");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  const queryKey = `${token}|${categoryFilter}|${dateFrom}|${dateTo}`;

  const [feedState, setFeedState] = useState({
    loadedToken: null,
    loadedQueryKey: null,
    report: null,
    client: null,
    entries: [],
    pagination: {
      page: 1,
      limit: BATCH_SIZE,
      total: 0,
      totalPages: 1,
      hasMore: false,
    },
    counts: { all: 0, reel: 0, staticPost: 0 },
    stats: null,
    error: "",
  });

  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState("");

  const scrollContainerRef = useRef(null);
  const sentinelRef = useRef(null);
  const generationRef = useRef(0);
  const inFlightRef = useRef({ queryKey: null, page: 0 });

  const initialLoading = feedState.loadedToken !== token;
  const filterLoading =
    feedState.loadedToken === token && feedState.loadedQueryKey !== queryKey;

  // Load page 1 whenever token or active filters change
  useEffect(() => {
    let active = true;
    const reqGen = ++generationRef.current;
    inFlightRef.current = { queryKey, page: 1 };

    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }

    publicReportsApi
      .getByToken(token, {
        page: 1,
        limit: BATCH_SIZE,
        category: categoryFilter,
        dateFrom,
        dateTo,
      })
      .then((data) => {
        if (!active || generationRef.current !== reqGen) return;
        inFlightRef.current = { queryKey: null, page: 0 };
        setLoadingMore(false);
        setLoadMoreError("");
        const pagination = data.pagination || {
          page: 1,
          limit: BATCH_SIZE,
          total: data.entries?.length || 0,
          totalPages: 1,
          hasMore: false,
        };
        setFeedState({
          loadedToken: token,
          loadedQueryKey: queryKey,
          report: data.report || null,
          client: data.client || null,
          entries: appendUniqueEntries([], data.entries || []),
          pagination: {
            ...pagination,
            hasMore:
              typeof pagination.hasMore === "boolean"
                ? pagination.hasMore
                : pagination.page < pagination.totalPages,
          },
          counts: data.counts || { all: 0, reel: 0, staticPost: 0 },
          stats: data.stats || null,
          error: "",
        });
      })
      .catch((err) => {
        if (!active || generationRef.current !== reqGen) return;
        inFlightRef.current = { queryKey: null, page: 0 };
        setLoadingMore(false);
        setFeedState((prev) => ({
          ...prev,
          loadedToken: token,
          loadedQueryKey: queryKey,
          report: prev.loadedToken === token ? prev.report : null,
          client: prev.loadedToken === token ? prev.client : null,
          entries: prev.loadedToken === token ? prev.entries : [],
          error: err.message || "Unable to load client report.",
        }));
      });

    return () => {
      active = false;
    };
  }, [token, categoryFilter, dateFrom, dateTo, queryKey]);

  const hasMore = Boolean(feedState.pagination?.hasMore);

  const loadNextBatch = useCallback(async () => {
    if (
      initialLoading ||
      filterLoading ||
      loadingMore ||
      !hasMore ||
      !feedState.report
    ) {
      return;
    }

    const nextPage = (feedState.pagination?.page || 1) + 1;
    if (
      inFlightRef.current.queryKey === queryKey &&
      inFlightRef.current.page === nextPage
    ) {
      return;
    }

    const reqGen = generationRef.current;
    inFlightRef.current = { queryKey, page: nextPage };
    setLoadingMore(true);
    setLoadMoreError("");

    try {
      const data = await publicReportsApi.getByToken(token, {
        page: nextPage,
        limit: BATCH_SIZE,
        category: categoryFilter,
        dateFrom,
        dateTo,
      });

      if (generationRef.current !== reqGen) return;

      const nextPagination = data.pagination || {
        page: nextPage,
        limit: BATCH_SIZE,
        total: feedState.pagination?.total || 0,
        totalPages: feedState.pagination?.totalPages || nextPage,
      };
      const computedHasMore =
        typeof nextPagination.hasMore === "boolean"
          ? nextPagination.hasMore
          : nextPagination.page < nextPagination.totalPages;

      setFeedState((prev) => ({
        ...prev,
        entries: appendUniqueEntries(prev.entries, data.entries || []),
        pagination: {
          ...nextPagination,
          hasMore: computedHasMore,
        },
        counts: data.counts || prev.counts,
        stats: data.stats || prev.stats,
      }));
    } catch (err) {
      if (generationRef.current !== reqGen) return;
      setLoadMoreError(err.message || "Failed to load additional posts.");
    } finally {
      if (inFlightRef.current.queryKey === queryKey && inFlightRef.current.page === nextPage) {
        inFlightRef.current = { queryKey: null, page: 0 };
      }
      if (generationRef.current === reqGen) {
        setLoadingMore(false);
      }
    }
  }, [
    initialLoading,
    filterLoading,
    loadingMore,
    hasMore,
    feedState.report,
    feedState.pagination,
    queryKey,
    token,
    categoryFilter,
    dateFrom,
    dateTo,
  ]);

  // Observe sentinel inside the scrollable container to trigger next batch
  useEffect(() => {
    const rootEl = scrollContainerRef.current;
    const targetEl = sentinelRef.current;
    if (!rootEl || !targetEl || !hasMore || filterLoading || loadMoreError) {
      return undefined;
    }

    if (typeof IntersectionObserver === "undefined") return undefined;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadNextBatch();
        }
      },
      {
        root: rootEl,
        rootMargin: "220px 0px",
        threshold: 0.01,
      }
    );

    observer.observe(targetEl);
    return () => observer.disconnect();
  }, [hasMore, filterLoading, loadMoreError, loadNextBatch]);

  function handleContainerScroll(e) {
    if (!hasMore || loadingMore || filterLoading || loadMoreError) return;
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 240) {
      loadNextBatch();
    }
  }

  const report = feedState.report;
  const client = feedState.client;
  const entries = feedState.entries;

  const counts = useMemo(
    () => ({
      All: feedState.counts?.all ?? 0,
      Reel: feedState.counts?.reel ?? 0,
      "Static Post": feedState.counts?.staticPost ?? 0,
    }),
    [feedState.counts]
  );

  const stats = useMemo(() => {
    if (feedState.stats) return feedState.stats;
    return calculateReportStats(entries);
  }, [feedState.stats, entries]);

  async function handleExportCsv() {
    if (!report) return;
    try {
      if (!IS_MOCK_MODE) {
        const blob = await publicReportsApi.exportCsv(token, {
          category: categoryFilter,
          dateFrom,
          dateTo,
        });
        if (blob) {
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = `${(client?.name || "client").toLowerCase().replace(/\s+/g, "-")}-report.csv`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          showToast("CSV exported", "success");
          return;
        }
      }
      exportEntriesToCsv(
        entries,
        `${(client?.name || "client").toLowerCase().replace(/\s+/g, "-")}-report.csv`
      );
      showToast(
        "CSV exported",
        "success",
        `${entries.length} deliverables exported.`
      );
    } catch (err) {
      showToast("Export failed", "error", err.message);
    }
  }

  if (initialLoading) {
    return (
      <div className="h-screen overflow-hidden bg-slate-50 px-4 py-12">
        <div className="mx-auto max-w-7xl space-y-4">
          <div className="h-36 animate-pulse rounded-2xl border border-slate-200 bg-white" />
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            {[1, 2, 3, 4].map((i) => (
              <div
                key={i}
                className="h-56 animate-pulse rounded-xl border border-slate-200 bg-white"
              />
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (feedState.error && !report) {
    return (
      <div className="flex h-screen items-center justify-center bg-slate-50 px-4 py-12">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-rose-50 text-rose-600">
            <AlertCircle className="h-6 w-6" />
          </div>
          <h1 className="mt-4 text-lg font-bold text-slate-900">
            Report Link Unavailable
          </h1>
          <p className="mt-2 text-sm text-slate-500">
            {feedState.error ||
              "This client report link is invalid or has been replaced with a newer link by your account team."}
          </p>
        </div>
      </div>
    );
  }

  if (!report) return null;

  const sharesAndComments =
    typeof stats.totalShares === "number" ||
    typeof stats.totalComments === "number"
      ? (stats.totalShares || 0) + (stats.totalComments || 0)
      : null;

  const hasFilters =
    categoryFilter !== "All" || dateFrom !== "" || dateTo !== "";
  const totalMatching = feedState.pagination?.total ?? entries.length;

  return (
    <div
      data-testid="client-preview-shell"
      className="flex h-screen flex-col overflow-hidden bg-slate-50 text-slate-900 print:h-auto print:overflow-visible"
    >
      {/* Clean Client-Facing Header (fixed at top) */}
      <header className="no-print shrink-0 border-b border-slate-200 bg-white">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-600 text-white">
              <FileBarChart2 className="h-4 w-4" />
            </div>
            <div>
              <span className="text-sm font-bold text-slate-900">
                WorkReports
              </span>
              <span className="ml-2 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                Client Report
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <span className="hidden items-center gap-1.5 text-xs text-slate-500 sm:inline-flex">
              <ShieldCheck className="h-4 w-4 text-emerald-600" />
              Verified client view
            </span>
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={totalMatching === 0}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5 text-slate-500" />
              Export CSV
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <Printer className="h-3.5 w-3.5 text-slate-500" />
              Print / PDF
            </button>
          </div>
        </div>
      </header>

      <main
        ref={scrollContainerRef}
        data-testid="client-preview-scroll-container"
        onScroll={handleContainerScroll}
        className="min-h-0 flex-1 overflow-y-auto print:overflow-visible"
      >
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-4 py-5 sm:px-6 lg:px-8">
          {/* Report Summary Card */}
          <section className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-xs sm:p-6">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex items-start gap-4">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-indigo-100 text-base font-bold text-indigo-700">
                  {getInitials(client?.name || "CL")}
                </div>
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h1 className="text-xl font-bold tracking-tight text-slate-900 sm:text-2xl">
                      {report.title}
                    </h1>
                    <StatusBadge status={report.status} showIcon size="md" />
                  </div>

                  <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-slate-600">
                    <span className="inline-flex items-center gap-1.5">
                      <Calendar className="h-3.5 w-3.5 text-slate-400" />
                      <span className="font-semibold text-slate-800">
                        {formatDate(report.periodStart)} — {formatDate(report.periodEnd)}
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <Building2 className="h-3.5 w-3.5 text-slate-400" />
                      <span className="font-semibold text-slate-800">
                        {client?.name || "Client"}
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <FolderKanban className="h-3.5 w-3.5 text-slate-400" />
                      <span className="font-semibold text-slate-800">
                        {report.projectName || "Campaign Delivery"}
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <UserCircle2 className="h-3.5 w-3.5 text-slate-400" />
                      <span>
                        Owner: {report.owner || client?.accountManager || "Account Team"}
                      </span>
                    </span>
                  </div>
                </div>
              </div>

              <span className="shrink-0 text-xs text-slate-400">
                {report.publishedAt
                  ? `Published ${formatDateTime(report.publishedAt)}`
                  : `Updated ${formatDateTime(report.updatedAt)}`}
              </span>
            </div>

            {report.summary ? (
              <p className="mt-4 rounded-xl border border-slate-100 bg-slate-50/80 px-4 py-3 text-sm leading-relaxed text-slate-700">
                {report.summary}
              </p>
            ) : null}
          </section>

          {/* Engagement Summary KPI Cards */}
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard
              label="Deliverables"
              value={stats.totalEntries}
              subtext={`${stats.reelsCount} Reels · ${stats.staticCount} Static Posts`}
              icon={Layers}
              tone="indigo"
            />
            <StatCard
              label="Total Views"
              value={formatMetric(stats.totalViews)}
              subtext={
                stats.totalViews === null
                  ? "Unavailable for selected posts"
                  : "Reported video/reel views"
              }
              icon={Eye}
              tone="sky"
            />
            <StatCard
              label="Total Likes"
              value={formatMetric(stats.totalLikes)}
              subtext={
                stats.totalLikes === null
                  ? "Unavailable for selected posts"
                  : "Verified likes & reactions"
              }
              icon={Heart}
              tone="emerald"
            />
            <StatCard
              label="Shares & Comments"
              value={formatMetric(sharesAndComments)}
              subtext={`${formatMetric(stats.totalShares)} shares · ${formatMetric(stats.totalComments)} comments`}
              icon={MessageSquare}
              tone="amber"
            />
          </div>

          {/* Filters Bar (sticky inside scrollable preview viewport) */}
          <section className="no-print sticky top-2 z-20 flex flex-col gap-3 rounded-xl border border-slate-200/90 bg-white/95 p-3.5 shadow-xs backdrop-blur-xs lg:flex-row lg:items-center lg:justify-between">
            <div className="inline-flex flex-wrap rounded-lg border border-slate-200 bg-slate-50 p-0.5">
              {CATEGORY_TABS.map(({ id, label, Icon }) => {
                const active = categoryFilter === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setCategoryFilter(id)}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                      active
                        ? "bg-white text-slate-900 shadow-2xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 text-slate-400" />
                    <span>{label}</span>
                    <span className="rounded-full bg-slate-100 px-1.5 text-[10px] font-semibold text-slate-600 tabular-nums">
                      {counts[id] ?? 0}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              <span className="text-slate-500 tabular-nums">
                Loaded {entries.length.toLocaleString("en-US")} of{" "}
                {totalMatching.toLocaleString("en-US")}
              </span>
              <label className="flex items-center gap-1.5 text-slate-600">
                <span>From</span>
                <input
                  type="date"
                  value={dateFrom}
                  onChange={(e) => setDateFrom(e.target.value)}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-indigo-500 focus:outline-none"
                />
              </label>
              <label className="flex items-center gap-1.5 text-slate-600">
                <span>To</span>
                <input
                  type="date"
                  value={dateTo}
                  onChange={(e) => setDateTo(e.target.value)}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-indigo-500 focus:outline-none"
                />
              </label>
              {hasFilters ? (
                <button
                  type="button"
                  onClick={() => {
                    setCategoryFilter("All");
                    setDateFrom("");
                    setDateTo("");
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-200"
                >
                  <FilterX className="h-3.5 w-3.5" />
                  Clear
                </button>
              ) : null}
            </div>
          </section>

          {/* Post Cards Grid + Infinite Scroll Sentinel */}
          {filterLoading ? (
            <div className="flex h-64 items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white text-xs font-medium text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />
              Loading posts...
            </div>
          ) : entries.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white p-12 text-center text-sm text-slate-500">
              No deliverables match the selected date or category filters.
            </div>
          ) : (
            <div className="space-y-4 pb-2">
              <section className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {entries.map((entry, idx) => (
                  <ClientPostCard
                    key={entry.key || entry.id || `${entry.postUrl}_${idx}`}
                    entry={entry}
                  />
                ))}
              </section>

              {/* Infinite Scroll Sentinel & Status Footer */}
              <div
                ref={sentinelRef}
                data-testid="client-preview-scroll-sentinel"
                className="flex flex-col items-center justify-center py-3 text-xs text-slate-500"
              >
                {loadingMore ? (
                  <span className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-4 py-1.5 font-medium text-slate-600 shadow-2xs">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600" />
                    Loading more posts...
                  </span>
                ) : loadMoreError ? (
                  <div className="inline-flex items-center gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2 text-rose-700">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{loadMoreError}</span>
                    <button
                      type="button"
                      onClick={loadNextBatch}
                      className="inline-flex items-center gap-1 rounded-md bg-white px-2.5 py-1 text-xs font-semibold text-rose-700 ring-1 ring-rose-200 hover:bg-rose-100"
                    >
                      <RefreshCw className="h-3 w-3" />
                      Retry
                    </button>
                  </div>
                ) : hasMore ? (
                  <span className="text-[11px] text-slate-400">
                    Scroll for more posts ({entries.length} of {totalMatching} loaded)
                  </span>
                ) : (
                  <span className="text-[11px] font-medium text-slate-400">
                    Showing all {entries.length.toLocaleString("en-US")} posts
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
