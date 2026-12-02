import { Link } from "react-router-dom";
import {
  Building2,
  Calendar,
  Copy,
  ExternalLink,
  Eye,
  FolderKanban,
  Globe,
  Pencil,
  RefreshCw,
  Send,
  Undo2,
  UserCircle2,
} from "lucide-react";
import { StatusBadge } from "./StatusBadge";
import {
  calculateReportStats,
  formatDate,
  formatDateTime,
  formatMetric,
} from "../utils/formatters";
import { getClientPreviewUrl } from "../api/api";

export function ReportCard({
  report,
  clientName = "",
  onRename,
  onTogglePublish,
  onCopyLink,
  onPreviewClient,
  onNewLink,
  onOpen = null,
}) {
  const stats = Array.isArray(report.entries)
    ? calculateReportStats(report.entries)
    : report.stats || calculateReportStats([]);
  const isPublished = report.status === "Published";
  const previewUrl = getClientPreviewUrl(report.publicToken);
  const reportRoute = `/clients/${report.clientId}/reports/${report.id}`;

  return (
    <article className="rounded-xl border border-slate-200/90 bg-white p-5 shadow-xs sm:p-6">
      {/* Header Row: Title, Status, Rename / Publish / Open */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <Link
              to={reportRoute}
              className="text-lg font-bold tracking-tight text-slate-900 hover:text-indigo-600"
            >
              {report.title}
            </Link>
            <StatusBadge status={report.status} showIcon size="md" />
          </div>

          {/* Metadata pills: Date range, Client name, Project name, Report owner */}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-slate-600">
            <span className="inline-flex items-center gap-1.5">
              <Calendar className="h-3.5 w-3.5 text-slate-400" />
              <span className="font-medium text-slate-500">Period:</span>
              <span className="font-semibold text-slate-800">
                {formatDate(report.periodStart)} — {formatDate(report.periodEnd)}
              </span>
            </span>

            {clientName ? (
              <span className="inline-flex items-center gap-1.5">
                <Building2 className="h-3.5 w-3.5 text-slate-400" />
                <span className="font-medium text-slate-500">Client:</span>
                <span className="font-semibold text-slate-800">{clientName}</span>
              </span>
            ) : null}

            <span className="inline-flex items-center gap-1.5">
              <FolderKanban className="h-3.5 w-3.5 text-slate-400" />
              <span className="font-medium text-slate-500">Project:</span>
              <span className="font-semibold text-slate-800">
                {report.projectName || "General Retainer"}
              </span>
            </span>

            <span className="inline-flex items-center gap-1.5">
              <UserCircle2 className="h-3.5 w-3.5 text-slate-400" />
              <span className="font-medium text-slate-500">Owner:</span>
              <span className="font-semibold text-slate-800">
                {report.owner || "Marcus Reid"}
              </span>
            </span>
          </div>

          {report.summary ? (
            <p className="max-w-3xl text-sm leading-relaxed text-slate-600">
              {report.summary}
            </p>
          ) : null}
        </div>

        {/* Primary Report Actions: Rename, Publish/Unpublish, Open */}
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onRename(report)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50"
          >
            <Pencil className="h-3.5 w-3.5 text-slate-400" />
            Rename
          </button>

          <button
            type="button"
            onClick={() => onTogglePublish(report)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${
              isPublished
                ? "border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100"
                : "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
            }`}
          >
            {isPublished ? (
              <>
                <Undo2 className="h-3.5 w-3.5" />
                Unpublish
              </>
            ) : (
              <>
                <Send className="h-3.5 w-3.5" />
                Publish
              </>
            )}
          </button>

          {onOpen ? (
            <button
              type="button"
              onClick={() => onOpen(report)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-indigo-600"
            >
              <span>Open</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </button>
          ) : (
            <Link
              to={reportRoute}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-indigo-600"
            >
              <span>Open</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </Link>
          )}
        </div>
      </div>

      {/* Client Preview URL Strip with Copy Link, Preview as Client, New Link */}
      <div className="mt-5 flex flex-col gap-3 rounded-xl border border-slate-200/80 bg-slate-50/90 p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
          <Globe className="h-4 w-4 shrink-0 text-indigo-500" />
          <span className="shrink-0 font-semibold text-slate-600">
            Client Preview URL:
          </span>
          <code className="truncate rounded-md bg-white px-2.5 py-1 font-mono text-[11px] text-slate-700 ring-1 ring-slate-200">
            {previewUrl}
          </code>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onCopyLink(report)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100"
          >
            <Copy className="h-3.5 w-3.5 text-slate-400" />
            Copy Link
          </button>

          <button
            type="button"
            onClick={() => onPreviewClient(report)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-100"
          >
            <Eye className="h-3.5 w-3.5" />
            Preview as Client
          </button>

          <button
            type="button"
            onClick={() => onNewLink(report)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100"
          >
            <RefreshCw className="h-3.5 w-3.5 text-slate-400" />
            New Link
          </button>
        </div>
      </div>

      {/* Quick Engagement Footer */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
        <div className="flex flex-wrap items-center gap-4 tabular-nums">
          <span>
            <strong className="font-semibold text-slate-800">
              {stats.totalEntries}
            </strong>{" "}
            deliverables ({stats.reelsCount} Reels · {stats.staticCount} Static)
          </span>
          <span>
            <strong className="font-semibold text-slate-800">
              {formatMetric(stats.totalViews)}
            </strong>{" "}
            views
          </span>
          <span>
            <strong className="font-semibold text-slate-800">
              {formatMetric(stats.totalLikes)}
            </strong>{" "}
            likes
          </span>
        </div>
        <span>Updated {formatDateTime(report.updatedAt)}</span>
      </div>
    </article>
  );
}
