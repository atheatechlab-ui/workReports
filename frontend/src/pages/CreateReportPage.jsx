import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, Calendar, FilePlus2, Save, Send } from "lucide-react";
import { clientsApi, reportsApi } from "../api/api";
import { AppLayout } from "../components/AppLayout";
import { useToast } from "../hooks/useToast";

function defaultPeriod() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const lastDay = new Date(year, now.getMonth() + 1, 0).getDate();
  return {
    start: `${year}-${month}-01`,
    end: `${year}-${month}-${String(lastDay).padStart(2, "0")}`,
    monthLabel: now.toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
    }),
  };
}

export function CreateReportPage() {
  const { clientId } = useParams();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const [period] = useState(() => defaultPeriod());

  const [client, setClient] = useState(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const [title, setTitle] = useState(
    `${period.monthLabel} — Social & Content Delivery Report`
  );
  const [projectName, setProjectName] = useState("");
  const [owner, setOwner] = useState("Marcus Reid");
  const [periodStart, setPeriodStart] = useState(period.start);
  const [periodEnd, setPeriodEnd] = useState(period.end);
  const [summary, setSummary] = useState("");

  useEffect(() => {
    let active = true;
    clientsApi
      .getById(clientId)
      .then((data) => {
        if (!active) return;
        setClient(data);
        setProjectName(data.defaultProject || "Monthly Content Retainer");
        setOwner(data.accountManager || "Marcus Reid");
      })
      .catch((err) => {
        if (active) setError(err.message || "Client not found.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [clientId]);

  async function handleSubmit(targetStatus) {
    if (!title.trim()) {
      setError("Report title is required.");
      return;
    }
    if (!periodStart || !periodEnd) {
      setError("Reporting start and end dates are required.");
      return;
    }

    setSubmitting(true);
    setError("");
    try {
      const created = await reportsApi.create(clientId, {
        title,
        projectName,
        owner,
        periodStart,
        periodEnd,
        summary,
        status: targetStatus,
      });
      showToast(
        targetStatus === "Published"
          ? "Report created & published"
          : "Draft report created",
        "success",
        "You can now add work URLs or upload CSV/XLSX files."
      );
      navigate(`/clients/${clientId}/reports/${created.id}`);
    } catch (err) {
      setError(err.message || "Failed to create report.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AppLayout
      breadcrumbs={[
        { label: client?.name || "Client", to: `/clients/${clientId}` },
        { label: "New Report" },
      ]}
      headerActions={
        <Link
          to={`/clients/${clientId}`}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Client
        </Link>
      }
    >
      {loading ? (
        <div className="h-64 animate-pulse rounded-xl border border-slate-200 bg-white" />
      ) : !client ? (
        <div className="rounded-xl border border-rose-200 bg-white p-8 text-center">
          <p className="text-sm font-semibold text-rose-700">
            {error || "Client not found."}
          </p>
          <Link
            to="/clients"
            className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white"
          >
            Back to Clients
          </Link>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="flex flex-col gap-4 rounded-xl border border-slate-200/90 bg-white p-6 shadow-xs sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3.5">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
                <FilePlus2 className="h-5 w-5" />
              </div>
              <div>
                <h1 className="text-xl font-bold tracking-tight text-slate-900">
                  Create Work Report
                </h1>
                <p className="mt-0.5 text-sm text-slate-500">
                  Client:{" "}
                  <span className="font-semibold text-slate-700">
                    {client.name}
                  </span>
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleSubmit("Draft")}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
              >
                <Save className="h-3.5 w-3.5" />
                Save as Draft
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleSubmit("Published")}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60"
              >
                <Send className="h-3.5 w-3.5" />
                Create & Publish
              </button>
            </div>
          </div>

          {error ? (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-700">
              {error}
            </div>
          ) : null}

          <section className="rounded-xl border border-slate-200/90 bg-white p-6 shadow-xs">
            <h2 className="text-base font-semibold text-slate-900">
              Report Configuration
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Configure title, project, report owner, reporting period, and summary. After creating the report, use Add Work to import single links, bulk URLs, or CSV/XLSX files.
            </p>

            <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="sm:col-span-2 lg:col-span-4">
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Report Title *
                </label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Project Name
                </label>
                <input
                  type="text"
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Report Owner
                </label>
                <input
                  type="text"
                  value={owner}
                  onChange={(e) => setOwner(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                  <Calendar className="h-3.5 w-3.5 text-slate-400" />
                  Period Start *
                </label>
                <input
                  type="date"
                  value={periodStart}
                  onChange={(e) => setPeriodStart(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                  <Calendar className="h-3.5 w-3.5 text-slate-400" />
                  Period End *
                </label>
                <input
                  type="date"
                  value={periodEnd}
                  onChange={(e) => setPeriodEnd(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div className="sm:col-span-2 lg:col-span-4">
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Executive Summary
                </label>
                <textarea
                  rows={3}
                  value={summary}
                  onChange={(e) => setSummary(e.target.value)}
                  placeholder="Summarize campaign performance, deliverables, and highlights for the client..."
                  className="w-full rounded-lg border border-slate-200 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
                />
              </div>
            </div>
          </section>
        </div>
      )}
    </AppLayout>
  );
}
