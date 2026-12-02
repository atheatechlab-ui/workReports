import { useState } from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Loader2,
  RefreshCw,
  RotateCcw,
} from "lucide-react";

const JOB_STATUS_STYLES = {
  queued: {
    label: "Queued",
    badge: "border-indigo-200 bg-indigo-50 text-indigo-700",
    bar: "bg-indigo-600",
  },
  processing: {
    label: "Processing",
    badge: "border-indigo-200 bg-indigo-50 text-indigo-700",
    bar: "bg-indigo-600",
  },
  completed: {
    label: "Completed",
    badge: "border-emerald-200 bg-emerald-50 text-emerald-700",
    bar: "bg-emerald-600",
  },
  completed_with_errors: {
    label: "Completed with Errors",
    badge: "border-amber-200 bg-amber-50 text-amber-800",
    bar: "bg-amber-500",
  },
  failed: {
    label: "Failed",
    badge: "border-rose-200 bg-rose-50 text-rose-700",
    bar: "bg-rose-600",
  },
  cancelled: {
    label: "Cancelled",
    badge: "border-slate-200 bg-slate-100 text-slate-700",
    bar: "bg-slate-500",
  },
};

export function ImportProgressPanel({
  job,
  failuresData = null,
  loadingFailures = false,
  onInspectFailures,
  onRetryFailures,
  onCancelJob,
  onRefreshJob,
}) {
  const [showFailures, setShowFailures] = useState(false);

  if (!job) return null;

  const isRunning = job.status === "queued" || job.status === "processing";
  const style = JOB_STATUS_STYLES[job.status] || JOB_STATUS_STYLES.queued;
  const pct =
    typeof job.progressPercent === "number"
      ? job.progressPercent
      : job.total > 0
        ? Math.min(100, Math.round(((job.processed || 0) / job.total) * 100))
        : 100;

  async function handleToggleFailures() {
    const next = !showFailures;
    setShowFailures(next);
    if (next && onInspectFailures) {
      await onInspectFailures(job.id);
    }
  }

  return (
    <section className="rounded-xl border border-slate-200/90 bg-white p-5 shadow-xs">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2.5">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${style.badge}`}
          >
            {isRunning ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : job.status === "completed" ? (
              <CheckCircle2 className="h-3.5 w-3.5" />
            ) : job.status === "cancelled" ? (
              <Ban className="h-3.5 w-3.5" />
            ) : (
              <AlertTriangle className="h-3.5 w-3.5" />
            )}
            {style.label}
          </span>

          <span className="text-xs font-semibold text-slate-800">
            Import Job{" "}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">
              {job.id}
            </code>
          </span>

          <span className="text-[11px] text-slate-500">
            Source: {job.fileName || job.sourceType}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isRunning && onRefreshJob ? (
            <button
              type="button"
              onClick={() => onRefreshJob(job.id)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>
          ) : null}

          {isRunning && onCancelJob ? (
            <button
              type="button"
              onClick={() => onCancelJob(job.id)}
              className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100"
            >
              <Ban className="h-3.5 w-3.5" />
              Cancel Import
            </button>
          ) : null}

          {job.failed > 0 ? (
            <button
              type="button"
              onClick={handleToggleFailures}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
            >
              {showFailures ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
              Failed URLs ({job.failed})
            </button>
          ) : null}

          {!isRunning && job.failed > 0 && onRetryFailures ? (
            <button
              type="button"
              onClick={() => onRetryFailures(job.id)}
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Retry Eligible Failures
            </button>
          ) : null}
        </div>
      </div>

      {/* Progress Bar */}
      <div className="mt-4">
        <div className="mb-1.5 flex items-center justify-between text-xs text-slate-600 tabular-nums">
          <span>
            {job.processed?.toLocaleString("en-US") || 0} of{" "}
            {job.total?.toLocaleString("en-US") || 0} processed
          </span>
          <span className="font-semibold text-slate-900">{pct}%</span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
          <div
            className={`h-full transition-all duration-300 ${style.bar}`}
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>

      {/* Counts Breakdown */}
      <div className="mt-4 grid grid-cols-3 gap-2 sm:grid-cols-6">
        <div className="rounded-lg bg-slate-50 px-3 py-2">
          <p className="text-[10px] font-medium text-slate-500 uppercase">Total</p>
          <p className="text-sm font-bold text-slate-900 tabular-nums">
            {(job.total || 0).toLocaleString("en-US")}
          </p>
        </div>
        <div className="rounded-lg bg-slate-50 px-3 py-2">
          <p className="text-[10px] font-medium text-slate-500 uppercase">Processed</p>
          <p className="text-sm font-bold text-slate-900 tabular-nums">
            {(job.processed || 0).toLocaleString("en-US")}
          </p>
        </div>
        <div className="rounded-lg bg-emerald-50/70 px-3 py-2">
          <p className="text-[10px] font-medium text-emerald-700 uppercase">Successful</p>
          <p className="text-sm font-bold text-emerald-800 tabular-nums">
            {(job.successful || 0).toLocaleString("en-US")}
          </p>
        </div>
        <div className="rounded-lg bg-rose-50/70 px-3 py-2">
          <p className="text-[10px] font-medium text-rose-700 uppercase">Failed</p>
          <p className="text-sm font-bold text-rose-800 tabular-nums">
            {(job.failed || 0).toLocaleString("en-US")}
          </p>
        </div>
        <div className="rounded-lg bg-amber-50/70 px-3 py-2">
          <p className="text-[10px] font-medium text-amber-700 uppercase">Duplicate</p>
          <p className="text-sm font-bold text-amber-800 tabular-nums">
            {(job.duplicate || 0).toLocaleString("en-US")}
          </p>
        </div>
        <div className="rounded-lg bg-indigo-50/70 px-3 py-2">
          <p className="text-[10px] font-medium text-indigo-700 uppercase">
            {job.cancelled > 0 ? "Cancelled" : "Pending"}
          </p>
          <p className="text-sm font-bold text-indigo-800 tabular-nums">
            {(job.cancelled > 0 ? job.cancelled : job.pending || 0).toLocaleString("en-US")}
          </p>
        </div>
      </div>

      {/* Expandable Failed URLs Inspection Table */}
      {showFailures ? (
        <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50/70 p-3">
          <div className="mb-2 flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-800">
              Failed Import Items
            </span>
            {failuresData ? (
              <span className="text-slate-500">
                {failuresData.retryableCount || 0} retryable ·{" "}
                {failuresData.pagination?.total || failuresData.items?.length || 0} total
              </span>
            ) : null}
          </div>

          {loadingFailures ? (
            <div className="flex items-center gap-2 py-4 text-xs text-slate-500">
              <Clock className="h-4 w-4 animate-spin" />
              Loading failure details...
            </div>
          ) : !failuresData?.items?.length ? (
            <p className="py-3 text-xs text-slate-500">
              No unresolved failures found for this job.
            </p>
          ) : (
            <div className="max-h-60 overflow-y-auto rounded-lg border border-slate-200 bg-white">
              <table className="min-w-full divide-y divide-slate-100 text-left text-xs">
                <thead className="bg-slate-50 text-[10px] font-semibold text-slate-500 uppercase">
                  <tr>
                    <th className="px-3 py-2">URL</th>
                    <th className="px-3 py-2">Error Code</th>
                    <th className="px-3 py-2">Reason</th>
                    <th className="px-3 py-2">Type</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {failuresData.items.map((item) => (
                    <tr key={item.id || item._id || item.originalUrl}>
                      <td className="max-w-xs truncate px-3 py-2 font-mono text-[11px] text-slate-700">
                        {item.originalUrl}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap font-mono text-[11px] text-rose-700">
                        {item.errorCode}
                      </td>
                      <td className="px-3 py-2 text-slate-600">
                        {item.errorMessage}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            item.retryable
                              ? "bg-amber-50 text-amber-800 ring-1 ring-amber-200"
                              : "bg-slate-100 text-slate-600"
                          }`}
                        >
                          {item.retryable ? "Retryable" : "Permanent"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
