import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  ArrowLeft,
  CheckCircle2,
  Eye,
  FileBarChart2,
  Mail,
  Plus,
  Search,
  User,
} from "lucide-react";
import { clientsApi, reportsApi } from "../api/api";
import { AppLayout } from "../components/AppLayout";
import { RenameReportModal } from "../components/RenameReportModal";
import { ReportCard } from "../components/ReportCard";
import { StatCard } from "../components/StatCard";
import { StatusBadge } from "../components/StatusBadge";
import { useToast } from "../hooks/useToast";
import { formatMetric, getInitials } from "../utils/formatters";
import {
  copyClientReportLink,
  openClientPreviewTab,
} from "../utils/reportActions";

export function ClientDetailPage() {
  const { clientId } = useParams();
  const [loadedKey, setLoadedKey] = useState(null);
  const [client, setClient] = useState(null);
  const [reports, setReports] = useState([]);
  const [error, setError] = useState("");
  const [statusFilter, setStatusFilter] = useState("All");
  const [search, setSearch] = useState("");
  const [renamingReport, setRenamingReport] = useState(null);
  const { showToast } = useToast();

  const loading = loadedKey !== clientId;

  useEffect(() => {
    let active = true;
    Promise.all([
      clientsApi.getById(clientId),
      reportsApi.listByClient(clientId),
    ])
      .then(([clientData, reportsData]) => {
        if (!active) return;
        setClient(clientData);
        setReports(reportsData);
        setError("");
        setLoadedKey(clientId);
      })
      .catch((err) => {
        if (!active) return;
        setClient(null);
        setReports([]);
        setError(err.message || "Failed to load client details.");
        setLoadedKey(clientId);
      });
    return () => {
      active = false;
    };
  }, [clientId]);

  const filteredReports = useMemo(() => {
    const q = search.trim().toLowerCase();
    return reports.filter((report) => {
      if (statusFilter !== "All" && report.status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return (
        report.title.toLowerCase().includes(q) ||
        (report.projectName || "").toLowerCase().includes(q) ||
        (report.owner || "").toLowerCase().includes(q)
      );
    });
  }, [reports, statusFilter, search]);

  const stats = useMemo(() => {
    const agg = reports.reduce(
      (acc, rep) => {
        acc.total += 1;
        if (rep.status === "Published") acc.published += 1;
        else acc.drafts += 1;
        if (Array.isArray(rep.entries)) {
          for (const e of rep.entries) {
            if (typeof e.views === "number") {
              acc.views += e.views;
              acc.hasViews = true;
            }
          }
        } else if (typeof rep.stats?.totalViews === "number") {
          acc.views += rep.stats.totalViews;
          acc.hasViews = true;
        }
        return acc;
      },
      { total: 0, published: 0, drafts: 0, views: 0, hasViews: false }
    );
    return {
      total: agg.total,
      published: agg.published,
      drafts: agg.drafts,
      views: agg.hasViews ? agg.views : null,
    };
  }, [reports]);

  async function handleRenameReport(report, newTitle) {
    const updated = await reportsApi.rename(clientId, report.id, newTitle);
    setReports((prev) =>
      prev.map((item) => (item.id === updated.id ? updated : item))
    );
    showToast("Report renamed", "success", updated.title);
  }

  async function handleTogglePublish(report) {
    try {
      const updated = await reportsApi.togglePublish(clientId, report.id);
      setReports((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item))
      );
      showToast(
        updated.status === "Published"
          ? "Report published"
          : "Report moved to Draft",
        "success",
        updated.status === "Published"
          ? "Client link is now live."
          : "Client link is unpublished."
      );
    } catch (err) {
      showToast("Action failed", "error", err.message);
    }
  }

  async function handleCopyLink(report) {
    try {
      const url = await copyClientReportLink(report.publicToken);
      showToast("Client link copied", "success", url);
    } catch {
      showToast("Could not copy link", "error");
    }
  }

  async function handleNewLink(report) {
    try {
      const updated = await reportsApi.regenerateToken(clientId, report.id);
      setReports((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item))
      );
      showToast(
        "New client link generated",
        "info",
        `Token: ${updated.publicToken}`
      );
    } catch (err) {
      showToast("Failed to regenerate link", "error", err.message);
    }
  }

  function handlePreviewClient(report) {
    openClientPreviewTab(report.publicToken);
  }

  return (
    <AppLayout
      breadcrumbs={[{ label: client?.name || "Client Details" }]}
      headerActions={
        client ? (
          <Link
            to={`/clients/${client.id}/reports/new`}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" />
            New Report
          </Link>
        ) : null
      }
    >
      {loading ? (
        <div className="space-y-4">
          <div className="h-32 animate-pulse rounded-xl border border-slate-200 bg-white" />
          <div className="h-48 animate-pulse rounded-xl border border-slate-200 bg-white" />
        </div>
      ) : error || !client ? (
        <div className="rounded-xl border border-rose-200 bg-white p-8 text-center">
          <p className="text-sm font-semibold text-rose-700">
            {error || "Client not found."}
          </p>
          <Link
            to="/clients"
            className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
          >
            <ArrowLeft className="h-4 w-4" />
            Back to Clients
          </Link>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Client Overview Header */}
          <div className="rounded-xl border border-slate-200/90 bg-white p-6 shadow-xs">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex items-start gap-4">
                <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-indigo-100 text-lg font-bold text-indigo-700">
                  {getInitials(client.name)}
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h1 className="text-xl font-bold tracking-tight text-slate-900 sm:text-2xl">
                      {client.name}
                    </h1>
                    <StatusBadge status={client.status} showIcon size="md" />
                  </div>
                  <p className="mt-1 text-sm text-slate-500">
                    {client.industry} · {client.billingType} · Account Manager:{" "}
                    <span className="font-medium text-slate-700">
                      {client.accountManager}
                    </span>
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-slate-600">
                    <span className="inline-flex items-center gap-1.5">
                      <User className="h-3.5 w-3.5 text-slate-400" />
                      {client.contactName}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <Mail className="h-3.5 w-3.5 text-slate-400" />
                      {client.contactEmail}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <Link
                  to="/clients"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  All Clients
                </Link>
                <Link
                  to={`/clients/${client.id}/reports/new`}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700"
                >
                  <Plus className="h-4 w-4" />
                  Create Work Report
                </Link>
              </div>
            </div>
          </div>

          {/* Client KPI Summary */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <StatCard
              label="Total Reports"
              value={stats.total}
              subtext={`${stats.drafts} draft${stats.drafts === 1 ? "" : "s"} in progress`}
              icon={FileBarChart2}
              tone="indigo"
            />
            <StatCard
              label="Published Reports"
              value={stats.published}
              subtext="Live for client viewing"
              icon={CheckCircle2}
              tone="emerald"
            />
            <StatCard
              label="Total Campaign Views"
              value={formatMetric(stats.views)}
              subtext="Across client reports"
              icon={Eye}
              tone="sky"
            />
          </div>

          {/* Reports Filter Header */}
          <div className="flex flex-col gap-3 rounded-xl border border-slate-200/90 bg-white p-4 shadow-xs sm:flex-row sm:items-center sm:justify-between">
            <div className="relative flex-1 sm:max-w-sm">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search reports, projects, or owners..."
                className="w-full rounded-lg border border-slate-200 bg-slate-50/50 py-2 pr-3 pl-9 text-sm text-slate-900 placeholder-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-2">
              {["All", "Published", "Draft"].map((status) => (
                <button
                  key={status}
                  type="button"
                  onClick={() => setStatusFilter(status)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    statusFilter === status
                      ? "bg-slate-900 text-white"
                      : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                  }`}
                >
                  {status}
                </button>
              ))}
            </div>
          </div>

          {/* Reports List */}
          {filteredReports.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white p-12 text-center">
              <FileBarChart2 className="mx-auto h-10 w-10 text-slate-300" />
              <h3 className="mt-3 text-sm font-semibold text-slate-900">
                No reports match this view
              </h3>
              <p className="mt-1 text-xs text-slate-500">
                Create a new work report for {client.name} or clear your filters.
              </p>
              <Link
                to={`/clients/${client.id}/reports/new`}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
              >
                <Plus className="h-4 w-4" />
                Create Work Report
              </Link>
            </div>
          ) : (
            <div className="space-y-4">
              {filteredReports.map((report) => (
                <ReportCard
                  key={report.id}
                  report={report}
                  clientName={client.name}
                  onRename={(rep) => setRenamingReport(rep)}
                  onTogglePublish={handleTogglePublish}
                  onCopyLink={handleCopyLink}
                  onPreviewClient={handlePreviewClient}
                  onNewLink={handleNewLink}
                />
              ))}
            </div>
          )}
        </div>
      )}

      <RenameReportModal
        report={renamingReport}
        onClose={() => setRenamingReport(null)}
        onSave={handleRenameReport}
      />
    </AppLayout>
  );
}
