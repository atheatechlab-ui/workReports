import { useEffect, useMemo, useRef, useState } from "react";
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Eye,
  Film,
  Image as ImageIcon,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { PostThumbnail } from "./PostThumbnail";
import { StatusBadge } from "./StatusBadge";
import {
  decodeDisplayText,
  exportEntriesToCsv,
  formatDate,
  formatDateHeading,
  formatDateTime,
  formatMetric,
} from "../utils/formatters";

const CATEGORY_TABS = [
  { id: "All", label: "All", Icon: Layers },
  { id: "Reel", label: "Reel", Icon: Film },
  { id: "Static Post", label: "Static Post", Icon: ImageIcon },
];

const PAGE_SIZE_OPTIONS = [10, 25, 50];

function metricTitle(entry, field) {
  const overrideVal = entry?.metricOverrides?.[field];
  if (typeof overrideVal === "number" && Number.isFinite(overrideVal)) {
    const orig = entry?.originalMetrics?.[field];
    return `Edited metric (Original: ${formatMetric(orig)})`;
  }
  const detail = entry?.metricDetails?.[field];
  if (detail?.reason) return detail.reason;
  if (typeof entry?.[field] !== "number") return "Unavailable";
  return undefined;
}

function buildPageNumbers(currentPage, totalPages) {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const pages = [1];
  const start = Math.max(2, currentPage - 1);
  const end = Math.min(totalPages - 1, currentPage + 1);

  if (start > 2) pages.push("ellipsis-start");
  for (let p = start; p <= end; p += 1) {
    pages.push(p);
  }
  if (end < totalPages - 1) pages.push("ellipsis-end");
  pages.push(totalPages);
  return pages;
}

export function WorkEntriesTable({
  entries = [],
  editable = false,
  loading = false,
  pagination = null,
  counts = null,
  category = null,
  search: controlledSearch = null,
  onCategoryChange = null,
  onSearchChange = null,
  onPageChange = null,
  onPageSizeChange = null,
  onAddWork = null,
  onDeleteSelected = null,
  exportFilename = "daily-work.csv",
  onExported = null,
  onServerExport = null,
  onRefreshEntry = null,
  onRefreshAll = null,
  onCancelRefreshAll = null,
  refreshingEntryId = null,
  refreshingAll = false,
  refreshProgress = null,
}) {
  const [localCategory, setLocalCategory] = useState("All");
  const [localSearch, setLocalSearch] = useState("");
  const [localPage, setLocalPage] = useState(1);
  const [localPageSize, setLocalPageSize] = useState(10);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [previewEntry, setPreviewEntry] = useState(null);

  const activePreviewEntry = useMemo(() => {
    if (!previewEntry) return null;
    return entries.find((item) => item.id === previewEntry.id) || previewEntry;
  }, [entries, previewEntry]);

  const scrollContainerRef = useRef(null);

  const isServerPaginated = Boolean(pagination && onPageChange);
  const activeCategory = category !== null ? category : localCategory;
  const activeSearch =
    controlledSearch !== null ? controlledSearch : localSearch;

  const localFilteredEntries = useMemo(() => {
    if (isServerPaginated) return entries;
    const q = activeSearch.trim().toLowerCase();
    return entries.filter((entry) => {
      if (activeCategory !== "All" && entry.category !== activeCategory) {
        return false;
      }
      if (!q) return true;
      const haystack = [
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
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [isServerPaginated, entries, activeCategory, activeSearch]);

  const activePage = isServerPaginated ? pagination.page : localPage;
  const activePageSize = isServerPaginated ? pagination.limit : localPageSize;
  const totalItems = isServerPaginated
    ? pagination.total
    : localFilteredEntries.length;
  const totalPages = isServerPaginated
    ? pagination.totalPages
    : Math.max(1, Math.ceil(totalItems / activePageSize));
  const safePage = Math.min(Math.max(1, activePage), totalPages);

  const visibleEntries = useMemo(() => {
    if (isServerPaginated) return entries;
    const start = (safePage - 1) * activePageSize;
    return localFilteredEntries.slice(start, start + activePageSize);
  }, [isServerPaginated, entries, localFilteredEntries, safePage, activePageSize]);

  const categoryCounts = useMemo(() => {
    if (counts) {
      return {
        All: counts.all ?? 0,
        Reel: counts.reel ?? 0,
        "Static Post": counts.staticPost ?? 0,
      };
    }
    return entries.reduce(
      (acc, entry) => {
        acc.All += 1;
        if (entry.category === "Reel") acc.Reel += 1;
        if (entry.category === "Static Post") acc["Static Post"] += 1;
        return acc;
      },
      { All: 0, Reel: 0, "Static Post": 0 }
    );
  }, [counts, entries]);

  // Reset internal scroll position to top whenever page, page size, or filters change
  useEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [safePage, activePageSize, activeCategory, activeSearch]);

  const dateGroups = useMemo(() => {
    const map = new Map();
    for (const entry of visibleEntries) {
      const key = entry.date || "Undated";
      if (!map.has(key)) {
        map.set(key, []);
      }
      map.get(key).push(entry);
    }
    return Array.from(map.entries())
      .sort(([dateA], [dateB]) => (dateA < dateB ? 1 : dateA > dateB ? -1 : 0))
      .map(([date, items]) => ({ date, items }));
  }, [visibleEntries]);

  const validSelectedIds = useMemo(() => {
    const existing = new Set(visibleEntries.map((e) => e.id));
    return new Set(Array.from(selectedIds).filter((id) => existing.has(id)));
  }, [visibleEntries, selectedIds]);

  function handleSelectCategory(nextCategory) {
    if (onCategoryChange) {
      onCategoryChange(nextCategory);
    } else {
      setLocalCategory(nextCategory);
      setLocalPage(1);
    }
  }

  function handleSearchInput(nextValue) {
    if (onSearchChange) {
      onSearchChange(nextValue);
    } else {
      setLocalSearch(nextValue);
      setLocalPage(1);
    }
  }

  function handleChangePage(nextPage) {
    const clamped = Math.min(Math.max(1, nextPage), totalPages);
    if (onPageChange) {
      onPageChange(clamped);
    } else {
      setLocalPage(clamped);
    }
  }

  function handleChangePageSize(nextSize) {
    const size = Number(nextSize) || 10;
    if (onPageSizeChange) {
      onPageSizeChange(size);
    } else {
      setLocalPageSize(size);
      setLocalPage(1);
    }
  }

  function toggleRow(id) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleGroup(items) {
    const allSelected = items.every((item) => validSelectedIds.has(item.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const item of items) {
        if (allSelected) next.delete(item.id);
        else next.add(item.id);
      }
      return next;
    });
  }

  async function handleExport() {
    const selectedItems = visibleEntries.filter((e) =>
      validSelectedIds.has(e.id)
    );
    if (selectedItems.length === 0 && onServerExport) {
      await onServerExport({ category: activeCategory, search: activeSearch });
      return;
    }
    const toExport =
      selectedItems.length > 0 ? selectedItems : localFilteredEntries;
    exportEntriesToCsv(toExport, exportFilename);
    if (onExported) {
      onExported(toExport.length);
    }
  }

  async function handleBulkDelete() {
    if (!onDeleteSelected || validSelectedIds.size === 0) return;
    const ids = Array.from(validSelectedIds);
    await onDeleteSelected(ids);
    setSelectedIds(new Set());
  }

  const startItem = totalItems === 0 ? 0 : (safePage - 1) * activePageSize + 1;
  const endItem =
    totalItems === 0 ? 0 : Math.min(safePage * activePageSize, totalItems);
  const pageNumbers = buildPageNumbers(safePage, totalPages);

  return (
    <section
      id="daily-work"
      className="flex flex-col rounded-xl border border-slate-200/90 bg-white shadow-xs"
    >
      {/* Header & Controls */}
      <div className="flex flex-col gap-4 border-b border-slate-100 px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h2 className="text-base font-bold text-slate-900">Daily Work</h2>
          <p className="text-xs text-slate-500">
            Grouped by date (newest first) · {totalItems.toLocaleString("en-US")}{" "}
            matching of {categoryCounts.All.toLocaleString("en-US")} deliverables
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
            {CATEGORY_TABS.map(({ id, label, Icon }) => {
              const active = activeCategory === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => handleSelectCategory(id)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                    active
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 text-slate-400" />
                  <span>{label}</span>
                  <span className="rounded-full bg-slate-100 px-1.5 py-0.2 text-[10px] font-semibold text-slate-600 tabular-nums">
                    {categoryCounts[id] ?? 0}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={activeSearch}
              onChange={(e) => handleSearchInput(e.target.value)}
              placeholder="Filter deliverable, page, ID..."
              className="w-48 rounded-lg border border-slate-200 bg-white py-1.5 pr-3 pl-8 text-xs text-slate-900 placeholder-slate-400 focus:border-indigo-500 focus:outline-none sm:w-56"
            />
          </div>

          <button
            type="button"
            onClick={handleExport}
            disabled={totalItems === 0}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5 text-slate-500" />
            {validSelectedIds.size > 0
              ? `Export Selected (${validSelectedIds.size})`
              : "Export CSV"}
          </button>

          {editable && onRefreshAll ? (
            <div className="inline-flex items-center gap-1.5">
              <button
                type="button"
                onClick={onRefreshAll}
                disabled={refreshingAll || totalItems === 0}
                title="Refresh views from original platform sources across all eligible deliverables in safe batches"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${
                    refreshingAll
                      ? "animate-spin text-indigo-600"
                      : "text-slate-500"
                  }`}
                />
                {refreshingAll
                  ? refreshProgress && typeof refreshProgress.processed === "number"
                    ? `Refreshing ${refreshProgress.processed.toLocaleString("en-US")}${
                        typeof refreshProgress.totalEligible === "number"
                          ? ` / ${refreshProgress.totalEligible.toLocaleString("en-US")}`
                          : ""
                      }...`
                    : "Refreshing..."
                  : "Refresh Views"}
              </button>
              {refreshingAll && onCancelRefreshAll ? (
                <button
                  type="button"
                  onClick={onCancelRefreshAll}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50 hover:text-rose-600"
                >
                  Stop
                </button>
              ) : null}
            </div>
          ) : null}

          {editable && onAddWork ? (
            <button
              type="button"
              onClick={onAddWork}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-indigo-700"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Work
            </button>
          ) : null}
        </div>
      </div>

      {/* Bulk Selection Bar */}
      {editable && validSelectedIds.size > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-100 bg-indigo-50/70 px-5 py-2.5 text-xs">
          <span className="font-semibold text-indigo-900">
            {validSelectedIds.size} deliverable
            {validSelectedIds.size === 1 ? "" : "s"} selected
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="rounded-md px-2.5 py-1 font-medium text-indigo-700 hover:bg-indigo-100"
            >
              Clear
            </button>
            {onDeleteSelected ? (
              <button
                type="button"
                onClick={handleBulkDelete}
                className="inline-flex items-center gap-1 rounded-md bg-rose-600 px-2.5 py-1 font-semibold text-white hover:bg-rose-700"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Remove Selected
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Fixed-Height Internal Scrollable Body */}
      <div
        ref={scrollContainerRef}
        data-testid="daily-work-scroll-container"
        className="h-[460px] overflow-y-auto divide-y divide-slate-200"
      >
        {loading ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs font-medium text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />
            Loading work entries...
          </div>
        ) : dateGroups.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-5 py-12 text-center">
            <p className="text-sm font-medium text-slate-700">
              {categoryCounts.All === 0
                ? "No daily work entries added yet."
                : "No entries match your current filter."}
            </p>
            {editable && onAddWork && categoryCounts.All === 0 ? (
              <button
                type="button"
                onClick={onAddWork}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
              >
                <Plus className="h-3.5 w-3.5" />
                Add Work
              </button>
            ) : null}
          </div>
        ) : (
          dateGroups.map(({ date, items }) => {
            const allGroupSelected =
              items.length > 0 &&
              items.every((item) => validSelectedIds.has(item.id));
            return (
              <div key={date} className="bg-white">
                <div className="sticky top-0 z-10 flex items-center justify-between border-b border-slate-100 bg-slate-50/95 px-5 py-2.5 backdrop-blur-xs">
                  <div className="flex items-center gap-2">
                    <Calendar className="h-3.5 w-3.5 text-indigo-500" />
                    <span className="text-xs font-bold text-slate-800">
                      {formatDateHeading(date)}
                    </span>
                    <span className="rounded-full bg-slate-200/80 px-2 py-0.5 text-[11px] font-semibold text-slate-700 tabular-nums">
                      {items.length} {items.length === 1 ? "entry" : "entries"}
                    </span>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="min-w-[1040px] w-full divide-y divide-slate-100 text-left text-xs">
                    <thead className="bg-white text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                      <tr>
                        {editable ? (
                          <th className="w-10 px-4 py-2.5 text-center">
                            <input
                              type="checkbox"
                              checked={allGroupSelected}
                              onChange={() => toggleGroup(items)}
                              aria-label={`Select all entries for ${date}`}
                              className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                            />
                          </th>
                        ) : null}
                        <th className="px-4 py-2.5">Deliverable/Post</th>
                        <th className="px-3 py-2.5">Date</th>
                        <th className="px-3 py-2.5">Category</th>
                        <th className="px-3 py-2.5">Team Member</th>
                        <th className="px-3 py-2.5">Page/Post ID</th>
                        <th className="px-3 py-2.5">Page</th>
                        <th className="px-3 py-2.5 text-right">Views</th>
                        <th className="px-3 py-2.5 text-right">Likes</th>
                        <th className="px-3 py-2.5 text-right">Shares</th>
                        <th className="px-3 py-2.5 text-right">Comments</th>
                        <th className="px-4 py-2.5">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {items.map((entry) => {
                        const isChecked = validSelectedIds.has(entry.id);
                        const postLink = entry.postUrl || entry.url;
                        const isReel = entry.category === "Reel";
                        const displayTitle =
                          decodeDisplayText(
                            entry.deliverable || entry.caption
                          ) || "Social Deliverable";
                        const displayCaption = decodeDisplayText(entry.caption);
                        const showCaptionSubline =
                          Boolean(displayCaption) &&
                          displayCaption !== displayTitle;
                        return (
                          <tr
                            key={entry.id}
                            className={`transition-colors hover:bg-slate-50/80 ${
                              isChecked ? "bg-indigo-50/40" : ""
                            }`}
                          >
                            {editable ? (
                              <td className="px-4 py-3 text-center">
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={() => toggleRow(entry.id)}
                                  aria-label={`Select ${displayTitle}`}
                                  className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                                />
                              </td>
                            ) : null}

                            <td className="max-w-sm px-4 py-3">
                              <div className="flex items-start gap-3">
                                <button
                                  type="button"
                                  onClick={() => setPreviewEntry(entry)}
                                  title="Preview post"
                                  aria-label={`Preview ${displayTitle}`}
                                  className="relative h-11 w-14 shrink-0 overflow-hidden rounded-lg border border-slate-200/90 bg-slate-100 transition-transform hover:scale-105 focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                                >
                                  <PostThumbnail
                                    src={entry.thumbnail}
                                    postUrl={entry.postUrl || entry.url}
                                    alt={displayTitle}
                                    isReel={isReel}
                                    iconClassName="h-4 w-4 opacity-80"
                                  />
                                </button>

                                <div className="min-w-0 flex-1">
                                  <button
                                    type="button"
                                    onClick={() => setPreviewEntry(entry)}
                                    className="block max-w-full truncate text-left font-semibold text-slate-900 hover:text-indigo-600"
                                    title={displayCaption || displayTitle}
                                  >
                                    {displayTitle}
                                  </button>
                                  {showCaptionSubline ? (
                                    <p
                                      className="mt-0.5 line-clamp-1 text-[11px] text-slate-500"
                                      title={displayCaption}
                                    >
                                      {displayCaption}
                                    </p>
                                  ) : null}
                                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px]">
                                    <span className="font-medium text-slate-500">
                                      {entry.platform || "Instagram"}
                                    </span>
                                    {postLink ? (
                                      <a
                                        href={postLink}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex max-w-[190px] items-center gap-1 truncate text-indigo-600 hover:underline"
                                      >
                                        <span className="truncate">
                                          {postLink}
                                        </span>
                                        <ExternalLink className="h-2.5 w-2.5 shrink-0" />
                                      </a>
                                    ) : null}
                                    <button
                                      type="button"
                                      onClick={() => setPreviewEntry(entry)}
                                      className="inline-flex items-center gap-0.5 font-medium text-slate-500 hover:text-indigo-600"
                                    >
                                      <Eye className="h-2.5 w-2.5" />
                                      Preview
                                    </button>
                                    {editable && onRefreshEntry ? (
                                      <button
                                        type="button"
                                        onClick={() => onRefreshEntry(entry)}
                                        disabled={
                                          Boolean(refreshingEntryId) || refreshingAll
                                        }
                                        className="inline-flex items-center gap-1 font-medium text-slate-500 hover:text-indigo-600 disabled:cursor-not-allowed disabled:opacity-50"
                                      >
                                        <RefreshCw
                                          className={`h-2.5 w-2.5 ${
                                            refreshingEntryId === entry.id
                                              ? "animate-spin text-indigo-600"
                                              : ""
                                          }`}
                                        />
                                        {refreshingEntryId === entry.id
                                          ? "Refreshing..."
                                          : "Refresh Views"}
                                      </button>
                                    ) : null}
                                  </div>
                                  {editable &&
                                  (entry.dataSource ||
                                    entry.fetchedAt ||
                                    entry.lastUpdatedAt) ? (
                                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-slate-400">
                                      {entry.dataSource ? (
                                        <span>Source: {entry.dataSource}</span>
                                      ) : null}
                                      {entry.fetchedAt || entry.lastUpdatedAt ? (
                                        <span>
                                          Fetched{" "}
                                          {formatDateTime(
                                            entry.fetchedAt || entry.lastUpdatedAt
                                          )}
                                        </span>
                                      ) : null}
                                    </div>
                                  ) : null}
                                </div>
                              </div>
                            </td>

                            <td className="px-3 py-3 whitespace-nowrap text-slate-600 tabular-nums">
                              {formatDate(entry.date)}
                            </td>

                            <td className="px-3 py-3 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                                  entry.category === "Reel"
                                    ? "bg-violet-50 text-violet-700 ring-1 ring-violet-200/70"
                                    : "bg-sky-50 text-sky-700 ring-1 ring-sky-200/70"
                                }`}
                              >
                                {entry.category === "Reel" ? (
                                  <Film className="h-3 w-3" />
                                ) : (
                                  <ImageIcon className="h-3 w-3" />
                                )}
                                {entry.category}
                              </span>
                            </td>

                            <td className="px-3 py-3 font-medium whitespace-nowrap text-slate-800">
                              {entry.member}
                            </td>

                            <td className="px-3 py-3 font-mono text-[11px] whitespace-nowrap text-slate-500">
                              {entry.pagePostId || "—"}
                            </td>

                            <td className="px-3 py-3 font-medium whitespace-nowrap text-slate-700">
                              {entry.page || "—"}
                            </td>

                            <td
                              title={metricTitle(entry, "views")}
                              className={`px-3 py-3 text-right font-semibold whitespace-nowrap tabular-nums ${
                                typeof entry.views === "number"
                                  ? "text-slate-900"
                                  : "text-slate-400"
                              }`}
                            >
                              {formatMetric(entry.views)}
                            </td>

                            <td
                              title={metricTitle(entry, "likes")}
                              className={`px-3 py-3 text-right whitespace-nowrap tabular-nums ${
                                typeof entry.likes === "number"
                                  ? "text-slate-700"
                                  : "text-slate-400"
                              }`}
                            >
                              {formatMetric(entry.likes)}
                            </td>

                            <td
                              title={metricTitle(entry, "shares")}
                              className={`px-3 py-3 text-right whitespace-nowrap tabular-nums ${
                                typeof entry.shares === "number"
                                  ? "text-slate-700"
                                  : "text-slate-400"
                              }`}
                            >
                              {formatMetric(entry.shares)}
                            </td>

                            <td
                              title={metricTitle(entry, "comments")}
                              className={`px-3 py-3 text-right whitespace-nowrap tabular-nums ${
                                typeof entry.comments === "number"
                                  ? "text-slate-700"
                                  : "text-slate-400"
                              }`}
                            >
                              {formatMetric(entry.comments)}
                            </td>

                            <td className="px-4 py-3 whitespace-nowrap">
                              <StatusBadge status={entry.status} />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Pagination Footer */}
      <div className="flex flex-col gap-3 border-t border-slate-100 bg-slate-50/70 px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
          <span className="tabular-nums">
            Showing{" "}
            <strong className="font-semibold text-slate-900">
              {startItem}–{endItem}
            </strong>{" "}
            of{" "}
            <strong className="font-semibold text-slate-900">
              {totalItems.toLocaleString("en-US")}
            </strong>
          </span>

          <label className="inline-flex items-center gap-1.5">
            <span>Rows:</span>
            <select
              aria-label="Entries per page"
              value={activePageSize}
              onChange={(e) => handleChangePageSize(e.target.value)}
              className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-800 focus:border-indigo-500 focus:outline-none"
            >
              {PAGE_SIZE_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => handleChangePage(safePage - 1)}
            disabled={safePage <= 1 || loading}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            Previous
          </button>

          {pageNumbers.map((item) =>
            typeof item === "string" ? (
              <span
                key={item}
                className="px-1.5 text-xs text-slate-400 select-none"
              >
                …
              </span>
            ) : (
              <button
                key={item}
                type="button"
                onClick={() => handleChangePage(item)}
                disabled={loading}
                className={`min-w-8 rounded-lg border px-2.5 py-1.5 text-xs font-semibold tabular-nums transition-colors ${
                  item === safePage
                    ? "border-indigo-600 bg-indigo-600 text-white shadow-2xs"
                    : "border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
                }`}
              >
                {item}
              </button>
            )
          )}

          <button
            type="button"
            onClick={() => handleChangePage(safePage + 1)}
            disabled={safePage >= totalPages || loading}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
          >
            Next
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Post Preview Modal */}
      {activePreviewEntry ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
          onClick={() => setPreviewEntry(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Post preview"
            className="w-full max-w-2xl overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                    {activePreviewEntry.platform || "Instagram"}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                      activePreviewEntry.category === "Reel"
                        ? "bg-violet-50 text-violet-700"
                        : "bg-sky-50 text-sky-700"
                    }`}
                  >
                    {activePreviewEntry.category === "Reel" ? (
                      <Film className="h-3 w-3" />
                    ) : (
                      <ImageIcon className="h-3 w-3" />
                    )}
                    {activePreviewEntry.category || "Static Post"}
                  </span>
                  <span className="text-xs text-slate-500">
                    {formatDate(activePreviewEntry.date)}
                  </span>
                </div>
                <p className="mt-1 truncate text-xs font-semibold text-slate-900">
                  {activePreviewEntry.page || activePreviewEntry.platform || "Post"} ·{" "}
                  <span className="font-mono font-normal text-slate-500">
                    {activePreviewEntry.pagePostId || "—"}
                  </span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewEntry(null)}
                aria-label="Close post preview"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-[75vh] overflow-y-auto p-5 space-y-4">
              <div className="relative h-64 w-full overflow-hidden rounded-xl border border-slate-200 bg-slate-100">
                <PostThumbnail
                  src={activePreviewEntry.thumbnail}
                  postUrl={activePreviewEntry.postUrl || activePreviewEntry.url}
                  alt={
                    decodeDisplayText(
                      activePreviewEntry.deliverable || activePreviewEntry.caption
                    ) || "Post preview"
                  }
                  isReel={activePreviewEntry.category === "Reel"}
                  className="h-full w-full object-contain bg-slate-950"
                  iconClassName="h-12 w-12 opacity-80"
                />
              </div>

              <div>
                <p className="text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
                  Caption / Deliverable
                </p>
                <p className="mt-1 whitespace-pre-line text-sm leading-relaxed text-slate-800">
                  {decodeDisplayText(
                    activePreviewEntry.caption || activePreviewEntry.deliverable
                  ) || "No caption available."}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                {[
                  { key: "views", label: "Views" },
                  { key: "likes", label: "Likes" },
                  { key: "shares", label: "Shares" },
                  { key: "comments", label: "Comments" },
                ].map(({ key, label }) => {
                  const val = activePreviewEntry[key];
                  const available = typeof val === "number";
                  const reason = metricTitle(activePreviewEntry, key);
                  return (
                    <div
                      key={key}
                      title={reason}
                      className="rounded-xl border border-slate-200/80 bg-slate-50 px-3 py-2.5"
                    >
                      <p className="text-[11px] font-medium text-slate-500">
                        {label}
                      </p>
                      <p
                        className={`mt-0.5 text-sm font-bold tabular-nums ${
                          available ? "text-slate-900" : "text-slate-400"
                        }`}
                      >
                        {available ? formatMetric(val) : "Unavailable"}
                      </p>
                      {!available && reason ? (
                        <p className="mt-0.5 line-clamp-2 text-[10px] leading-tight text-slate-400">
                          {reason}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs text-slate-500">
                <div className="space-y-0.5">
                  <p>Source: {activePreviewEntry.dataSource || "Unavailable"}</p>
                  {editable &&
                  (activePreviewEntry.fetchedAt ||
                    activePreviewEntry.lastUpdatedAt) ? (
                    <p className="text-[11px] text-slate-400">
                      Last fetched:{" "}
                      {formatDateTime(
                        activePreviewEntry.fetchedAt ||
                          activePreviewEntry.lastUpdatedAt
                      )}
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {editable && onRefreshEntry ? (
                    <button
                      type="button"
                      onClick={() => onRefreshEntry(activePreviewEntry)}
                      disabled={Boolean(refreshingEntryId) || refreshingAll}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${
                          refreshingEntryId === activePreviewEntry.id
                            ? "animate-spin text-indigo-600"
                            : "text-slate-500"
                        }`}
                      />
                      {refreshingEntryId === activePreviewEntry.id
                        ? "Refreshing..."
                        : "Refresh Views"}
                    </button>
                  ) : null}
                  {activePreviewEntry.postUrl || activePreviewEntry.url ? (
                    <a
                      href={activePreviewEntry.postUrl || activePreviewEntry.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-700"
                    >
                      Open Original Post
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
