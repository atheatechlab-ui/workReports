import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  Eye,
  FileBarChart2,
  Mail,
  Plus,
  Search,
  UserCheck,
} from "lucide-react";
import { clientsApi } from "../api/api";
import { AppLayout } from "../components/AppLayout";
import { CreateClientModal } from "../components/CreateClientModal";
import { StatCard } from "../components/StatCard";
import { StatusBadge } from "../components/StatusBadge";
import { useToast } from "../hooks/useToast";
import { useAuth } from "../hooks/useAuth";
import { formatMetric, getInitials } from "../utils/formatters";

const ACCENT_RING = {
  indigo: "bg-indigo-100 text-indigo-700",
  emerald: "bg-emerald-100 text-emerald-700",
  sky: "bg-sky-100 text-sky-700",
  amber: "bg-amber-100 text-amber-700",
  violet: "bg-violet-100 text-violet-700",
  rose: "bg-rose-100 text-rose-700",
};

export function ClientsPage() {
  const [clients, setClients] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("All");
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const { showToast } = useToast();
  const { user } = useAuth();

  useEffect(() => {
    if (!user?.uid) {
      setClients([]);
      setLoading(false);
      return undefined;
    }
    let active = true;
    setClients([]);
    setLoading(true);
    setError("");
    clientsApi
      .list()
      .then((data) => {
        if (active) {
          setClients(data);
          setError("");
        }
      })
      .catch((err) => {
        if (active) {
          setClients([]);
          setError(err.message || "Failed to load clients.");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [user?.uid, user?.organizationId]);

  async function handleCreateClient(formValues) {
    const created = await clientsApi.create(formValues);
    setClients((prev) => [created, ...prev]);
    showToast("Client created", "success", `${created.name} added to CRM.`);
  }

  const filteredClients = useMemo(() => {
    const q = search.trim().toLowerCase();
    return clients.filter((client) => {
      if (statusFilter !== "All" && client.status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return [
        client.name,
        client.industry,
        client.contactName,
        client.contactEmail,
        client.accountManager,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [clients, search, statusFilter]);

  const summary = useMemo(() => {
    return clients.reduce(
      (acc, client) => {
        acc.totalClients += 1;
        acc.totalReports += client.reportCount || 0;
        acc.publishedReports += client.publishedCount || 0;
        acc.totalViews += Number(client.totalViews || 0);
        return acc;
      },
      {
        totalClients: 0,
        totalReports: 0,
        publishedReports: 0,
        totalViews: 0,
      }
    );
  }, [clients]);

  return (
    <AppLayout
      breadcrumbs={[{ label: "All Clients" }]}
      onOpenNewClient={() => setIsCreateOpen(true)}
      headerActions={
        <button
          type="button"
          onClick={() => setIsCreateOpen(true)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-indigo-700"
        >
          <Plus className="h-4 w-4" />
          New Client
        </button>
      }
    >
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Clients & Work Reports
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Select a client to manage work reports, track daily deliverables, and share live client portals.
          </p>
        </div>

        {/* KPI Cards */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard
            label="Total Clients"
            value={summary.totalClients}
            subtext="Active & onboarding accounts"
            icon={Building2}
            tone="indigo"
          />
          <StatCard
            label="Total Reports"
            value={summary.totalReports}
            subtext="Across all client workspaces"
            icon={FileBarChart2}
            tone="sky"
          />
          <StatCard
            label="Published Reports"
            value={summary.publishedReports}
            subtext="Visible via client links"
            icon={CheckCircle2}
            tone="emerald"
          />
          <StatCard
            label="Total Campaign Views"
            value={formatMetric(summary.totalViews)}
            subtext="Across reported deliverables"
            icon={Eye}
            tone="amber"
          />
        </div>

        {/* Search & Filter Bar */}
        <div className="flex flex-col gap-3 rounded-xl border border-slate-200/90 bg-white p-4 shadow-xs sm:flex-row sm:items-center sm:justify-between">
          <div className="relative flex-1 sm:max-w-sm">
            <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search clients, contacts, or industry..."
              className="w-full rounded-lg border border-slate-200 bg-slate-50/50 py-2 pr-3 pl-9 text-sm text-slate-900 placeholder-slate-400 focus:border-indigo-500 focus:bg-white focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {["All", "Active", "Onboarding", "Paused"].map((status) => (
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

        {error ? (
          <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">
            {error}
          </div>
        ) : null}

        {/* Clients Grid */}
        {loading ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {[1, 2, 3, 4].map((item) => (
              <div
                key={item}
                className="h-44 animate-pulse rounded-xl border border-slate-200 bg-white p-5"
              />
            ))}
          </div>
        ) : filteredClients.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 bg-white p-12 text-center">
            <Building2 className="mx-auto h-10 w-10 text-slate-300" />
            <h3 className="mt-3 text-sm font-semibold text-slate-900">
              {clients.length === 0
                ? "No clients in this organization yet"
                : "No clients found"}
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              {clients.length === 0
                ? "This organization has no reports or client workspaces yet. Create your first client to get started."
                : "Try adjusting your search filter or create a new client workspace."}
            </p>
            <button
              type="button"
              onClick={() => setIsCreateOpen(true)}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              <Plus className="h-4 w-4" />
              Create Client
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {filteredClients.map((client) => {
              const avatarTone =
                ACCENT_RING[client.accentColor] || ACCENT_RING.indigo;
              return (
                <div
                  key={client.id}
                  className="group flex flex-col justify-between rounded-xl border border-slate-200/90 bg-white p-5 shadow-xs transition-all hover:border-indigo-200 hover:shadow-md"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <div
                          className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-sm font-bold ${avatarTone}`}
                        >
                          {getInitials(client.name)}
                        </div>
                        <div className="min-w-0">
                          <Link
                            to={`/clients/${client.id}`}
                            className="block truncate text-base font-semibold text-slate-900 group-hover:text-indigo-600"
                          >
                            {client.name}
                          </Link>
                          <p className="truncate text-xs text-slate-500">
                            {client.industry} · {client.billingType}
                          </p>
                        </div>
                      </div>
                      <StatusBadge status={client.status} />
                    </div>

                    <div className="mt-4 grid grid-cols-2 gap-3 rounded-lg bg-slate-50/80 p-3 text-xs">
                      <div className="flex items-center gap-2 text-slate-600">
                        <UserCheck className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        <span className="truncate">{client.contactName}</span>
                      </div>
                      <div className="flex items-center gap-2 text-slate-600">
                        <Mail className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        <span className="truncate">{client.contactEmail}</span>
                      </div>
                    </div>
                  </div>

                  <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-3.5">
                    <div className="flex items-center gap-4 text-xs text-slate-500 tabular-nums">
                      <span>
                        <strong className="font-semibold text-slate-900">
                          {client.reportCount || 0}
                        </strong>{" "}
                        reports
                      </span>
                      <span>
                        <strong className="font-semibold text-emerald-700">
                          {client.publishedCount || 0}
                        </strong>{" "}
                        published
                      </span>
                      <span>
                        <strong className="font-semibold text-slate-900">
                          {formatMetric(client.totalViews)}
                        </strong>{" "}
                        views
                      </span>
                    </div>

                    <Link
                      to={`/clients/${client.id}`}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-700"
                    >
                      View Reports
                      <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <CreateClientModal
        isOpen={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        onCreate={handleCreateClient}
      />
    </AppLayout>
  );
}
