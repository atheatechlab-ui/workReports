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
  SlidersHorizontal,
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

const OVERRIDE_KEYS = ["totalViews", "totalLikes", "totalComments", "totalShares"];

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-1";

const btnBase = `inline-flex items-center justify-center gap-1.5 rounded-lg text-xs font-semibold transition-colors ${focusRing}`;
const btnSecondary = `${btnBase} border border-slate-200 bg-white px-3 py-2 text-slate-700 hover:bg-slate-50`;

function Meta({ icon: Icon, label, children }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={label}>
      <Icon className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
      <span className="sr-only">{label}:</span>
      <span className="truncate font-medium text-slate-700">{children}</span>
    </span>
  );
}

function Stat({ label, value }) {
  return (
    <div className="rounded-lg bg-slate-50 px-3 py-2.5">
      <dt className="text-[11px] font-medium text-slate-500">{label}</dt>
      <dd className="mt-0.5 text-base font-semibold tabular-nums text-slate-900">
        {formatMetric(value)}
      </dd>
    </div>
  );
}

export function ReportCard({
  report,
  clientName = "",
  onRename,
  onTogglePublish,
  onCopyLink,
  onPreviewClient,
  onNewLink,
  onOpen = null,
  onEditTotals = null,
}) {
  const calculatedStats = Array.isArray(report.entries)
    ? calculateReportStats(report.entries)
    : report.calculatedStats || report.stats || calculateReportStats([]);
  const overrides = report.metricOverrides || {};
  const pick = (key) =>
    typeof overrides[key] === "number" ? overrides[key] : calculatedStats[key];

  const stats = Array.isArray(report.entries)
    ? {
        ...calculatedStats,
        totalViews: pick("totalViews"),
        totalLikes: pick("totalLikes"),
        totalComments: pick("totalComments"),
        totalShares: pick("totalShares"),
      }
    : report.stats || calculatedStats;

  const hasTotalOverrides = OVERRIDE_KEYS.some(
    (k) => typeof overrides[k] === "number"
  );
  const isPublished = report.status === "Published";
  const previewUrl = getClientPreviewUrl(report.publicToken);
  const reportRoute = `/clients/${report.clientId}/reports/${report.id}`;

  const metrics = [
    { label: "Views", value: stats.totalViews },
    { label: "Likes", value: stats.totalLikes },
    { label: "Comments", value: stats.totalComments },
    { label: "Shares", value: stats.totalShares },
  ].filter((m) => m.value !== undefined);

  const openClasses = `${btnBase} bg-slate-900 px-4 py-2 text-white hover:bg-indigo-600`;

  return (
    <article className="rounded-2xl border border-slate-200 bg-white shadow-xs">
      {/* Header */}
      <div className="flex flex-col gap-4 p-5 sm:p-6 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <Link
              to={reportRoute}
              className={`rounded text-lg font-bold tracking-tight text-slate-900 hover:text-indigo-600 ${focusRing}`}
            >
              {report.title}
            </Link>
            <StatusBadge status={report.status} showIcon size="md" />
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs">
            <Meta icon={Calendar} label="Period">
              {formatDate(report.periodStart)} – {formatDate(report.periodEnd)}
            </Meta>
            {clientName ? (
              <Meta icon={Building2} label="Client">
                {clientName}
              </Meta>
            ) : null}
            <Meta icon={FolderKanban} label="Project">
              {report.projectName || "General Retainer"}
            </Meta>
            <Meta icon={UserCircle2} label="Owner">
              {report.owner || "Marcus Reid"}
            </Meta>
          </div>

          {report.summary ? (
            <p className="mt-3 line-clamp-2 max-w-2xl text-sm leading-relaxed text-slate-600">
              {report.summary}
            </p>
          ) : null}
        </div>

        {/* Actions */}
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onRename(report)}
            className={btnSecondary}
          >
            <Pencil className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            Rename
          </button>

          <button
            type="button"
            onClick={() => onTogglePublish(report)}
            className={`${btnBase} border px-3 py-2 ${
              isPublished
                ? "border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100"
                : "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
            }`}
          >
            {isPublished ? (
              <>
                <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                Unpublish
              </>
            ) : (
              <>
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                Publish
              </>
            )}
          </button>

          {onOpen ? (
            <button
              type="button"
              onClick={() => onOpen(report)}
              className={openClasses}
            >
              Open
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          ) : (
            <Link to={reportRoute} className={openClasses}>
              Open
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          )}
        </div>
      </div>

      {/* Metrics */}
      <div className="border-t border-slate-100 px-5 py-4 sm:px-6">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-slate-500">
            <span className="font-semibold text-slate-800 tabular-nums">
              {stats.totalEntries}
            </span>{" "}
            deliverables: {stats.reelsCount} Reels, {stats.staticCount} Static
          </p>

          {onEditTotals ? (
            <button
              type="button"
              onClick={() => onEditTotals(report)}
              className={`${btnBase} px-2.5 py-1 text-indigo-700 hover:bg-indigo-50`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
              Edit totals
              {hasTotalOverrides ? (
                <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                  Edited
                </span>
              ) : null}
            </button>
          ) : null}
        </div>

        <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {metrics.map((m) => (
            <Stat key={m.label} label={m.label} value={m.value} />
          ))}
        </dl>
      </div>

      {/* Client link */}
      <div className="flex flex-col gap-3 rounded-b-2xl border-t border-slate-100 bg-slate-50/70 px-5 py-3.5 sm:px-6 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Globe
            className={`h-4 w-4 shrink-0 ${
              isPublished ? "text-emerald-500" : "text-slate-400"
            }`}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p className="text-[11px] font-medium text-slate-500">
              {isPublished ? "Client link is live" : "Client link (not published yet)"}
            </p>
            <code className="block truncate font-mono text-xs text-slate-700">
              {previewUrl}
            </code>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onCopyLink(report)}
            className={btnSecondary}
          >
            <Copy className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            Copy link
          </button>
          <button
            type="button"
            onClick={() => onPreviewClient(report)}
            className={`${btnBase} border border-indigo-200 bg-indigo-50 px-3 py-2 text-indigo-700 hover:bg-indigo-100`}
          >
            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            Preview as client
          </button>
          <button
            type="button"
            onClick={() => onNewLink(report)}
            className={btnSecondary}
          >
            <RefreshCw className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            New link
          </button>
        </div>
      </div>

      <p className="px-5 pb-3.5 pt-2.5 text-right text-[11px] text-slate-400 sm:px-6">
        Updated {formatDateTime(report.updatedAt)}
      </p>
    </article>
  );
}