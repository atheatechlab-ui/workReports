import { useEffect, useState } from "react";
import { Link, NavLink, useLocation, useParams } from "react-router-dom";
import {
  Building2,
  ChevronRight,
  FileBarChart2,
  LayoutDashboard,
  Menu,
  Plus,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { clientsApi } from "../api/api";
import { getInitials } from "../utils/formatters";

const ACCENT_BG = {
  indigo: "bg-indigo-100 text-indigo-700",
  emerald: "bg-emerald-100 text-emerald-700",
  sky: "bg-sky-100 text-sky-700",
  amber: "bg-amber-100 text-amber-700",
  violet: "bg-violet-100 text-violet-700",
  rose: "bg-rose-100 text-rose-700",
};

export function AppLayout({
  children,
  breadcrumbs = [],
  headerActions = null,
  onOpenNewClient = null,
}) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [clients, setClients] = useState([]);
  const [clientQuery, setClientQuery] = useState("");
  const { clientId } = useParams();
  const location = useLocation();

  useEffect(() => {
    let active = true;
    clientsApi
      .list()
      .then((data) => {
        if (active) setClients(data);
      })
      .catch(() => {
        // Sidebar quick switcher is non-critical; page views handle errors explicitly.
      });
    return () => {
      active = false;
    };
  }, [location.pathname]);

  const filteredSidebarClients = clients.filter((client) =>
    client.name.toLowerCase().includes(clientQuery.trim().toLowerCase())
  );

  const sidebarContent = (
    <div className="flex h-full flex-col bg-slate-900 text-slate-100">
      {/* Brand */}
      <div className="flex h-16 items-center justify-between border-b border-slate-800 px-5">
        <Link to="/clients" className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-sm">
            <FileBarChart2 className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm font-bold tracking-tight text-white">
              WorkReports
            </div>
            <div className="text-[11px] font-medium text-slate-400">
              Client Delivery CRM
            </div>
          </div>
        </Link>
        <button
          type="button"
          onClick={() => setSidebarOpen(false)}
          className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white lg:hidden"
          aria-label="Close sidebar"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {/* Primary Navigation */}
      <div className="px-3 pt-4">
        <p className="px-3 pb-2 text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
          Workspace
        </p>
        <nav className="space-y-1">
          <NavLink
            to="/clients"
            end
            onClick={() => setSidebarOpen(false)}
            className={({ isActive }) =>
              `flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                isActive
                  ? "bg-indigo-600 text-white shadow-xs"
                  : "text-slate-300 hover:bg-slate-800 hover:text-white"
              }`
            }
          >
            <LayoutDashboard className="h-4 w-4 shrink-0" />
            <span>Clients Overview</span>
          </NavLink>
          {clientId ? (
            <NavLink
              to={`/clients/${clientId}/reports/new`}
              onClick={() => setSidebarOpen(false)}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  isActive
                    ? "bg-indigo-600 text-white shadow-xs"
                    : "text-slate-300 hover:bg-slate-800 hover:text-white"
                }`
              }
            >
              <Plus className="h-4 w-4 shrink-0" />
              <span>New Work Report</span>
            </NavLink>
          ) : null}
        </nav>
      </div>

      {/* Client Quick Switcher */}
      <div className="mt-6 flex min-h-0 flex-1 flex-col px-3">
        <div className="flex items-center justify-between px-3 pb-2">
          <p className="text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
            Clients ({clients.length})
          </p>
          {onOpenNewClient ? (
            <button
              type="button"
              onClick={() => {
                setSidebarOpen(false);
                onOpenNewClient();
              }}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-indigo-300 hover:bg-slate-800 hover:text-white"
            >
              <Plus className="h-3 w-3" />
              Add
            </button>
          ) : null}
        </div>

        <div className="px-2 pb-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={clientQuery}
              onChange={(e) => setClientQuery(e.target.value)}
              placeholder="Jump to client..."
              className="w-full rounded-lg border border-slate-700/80 bg-slate-800/80 py-1.5 pr-3 pl-8 text-xs text-slate-100 placeholder-slate-400 focus:border-indigo-500 focus:outline-none"
            />
          </div>
        </div>

        <div className="flex-1 space-y-1 overflow-y-auto px-1 pb-4">
          {filteredSidebarClients.map((client) => {
            const isSelected = client.id === clientId;
            const avatarTone =
              ACCENT_BG[client.accentColor] || ACCENT_BG.indigo;
            return (
              <Link
                key={client.id}
                to={`/clients/${client.id}`}
                onClick={() => setSidebarOpen(false)}
                className={`group flex items-center justify-between rounded-lg px-2.5 py-2 text-sm transition-colors ${
                  isSelected
                    ? "bg-slate-800 text-white ring-1 ring-indigo-500/60"
                    : "text-slate-300 hover:bg-slate-800/70 hover:text-white"
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[11px] font-bold ${avatarTone}`}
                  >
                    {getInitials(client.name)}
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-xs font-medium text-inherit">
                      {client.name}
                    </p>
                    <p className="truncate text-[11px] text-slate-400">
                      {client.reportCount || 0} reports
                    </p>
                  </div>
                </div>
                <ChevronRight
                  className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                    isSelected
                      ? "text-indigo-400"
                      : "text-slate-500 group-hover:translate-x-0.5 group-hover:text-slate-300"
                  }`}
                />
              </Link>
            );
          })}

          {filteredSidebarClients.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-slate-500">
              No matching clients
            </div>
          ) : null}
        </div>
      </div>

      {/* Footer Info */}
      <div className="border-t border-slate-800 p-3">
        <div className="flex items-center gap-2.5 rounded-lg bg-slate-800/60 px-3 py-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-indigo-500/20 text-indigo-300">
            <Sparkles className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-slate-200">
              Frontend Mock Mode
            </p>
            <p className="truncate text-[11px] text-slate-400">
              Changes persist in browser
            </p>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-slate-50 text-slate-900">
      {/* Desktop Sidebar */}
      <aside className="hidden w-68 shrink-0 lg:block">{sidebarContent}</aside>

      {/* Mobile Drawer */}
      {sidebarOpen ? (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs"
            onClick={() => setSidebarOpen(false)}
          />
          <div className="relative z-10 w-72 max-w-[85vw]">
            {sidebarContent}
          </div>
        </div>
      ) : null}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Navigation Bar */}
        <header className="sticky top-0 z-20 flex h-16 shrink-0 items-center justify-between gap-4 border-b border-slate-200 bg-white/95 px-4 backdrop-blur-sm sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-100 lg:hidden"
              aria-label="Open navigation menu"
            >
              <Menu className="h-5 w-5" />
            </button>

            <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-sm">
              <Link
                to="/clients"
                className="inline-flex items-center gap-1.5 font-medium text-slate-500 hover:text-slate-900"
              >
                <Building2 className="h-4 w-4 text-slate-400" />
                <span className="hidden sm:inline">Clients</span>
              </Link>
              {breadcrumbs.map((crumb, idx) => {
                const isLast = idx === breadcrumbs.length - 1;
                return (
                  <span key={`${crumb.label}-${idx}`} className="flex min-w-0 items-center gap-1.5">
                    <ChevronRight className="h-4 w-4 shrink-0 text-slate-300" />
                    {crumb.to && !isLast ? (
                      <Link
                        to={crumb.to}
                        className="truncate font-medium text-slate-500 hover:text-slate-900"
                      >
                        {crumb.label}
                      </Link>
                    ) : (
                      <span className="truncate font-semibold text-slate-900">
                        {crumb.label}
                      </span>
                    )}
                  </span>
                );
              })}
            </nav>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            {headerActions}
          </div>
        </header>

        {/* Page Content */}
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {children}
        </main>
      </div>
    </div>
  );
}
