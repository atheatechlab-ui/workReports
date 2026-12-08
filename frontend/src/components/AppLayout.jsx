import { useEffect, useState } from "react";
import {
  Link,
  NavLink,
  useLocation,
  useNavigate,
  useParams,
} from "react-router-dom";
import {
  Building2,
  ChevronRight,
  FileBarChart2,
  LayoutDashboard,
  LogOut,
  Menu,
  Plus,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { clientsApi, IS_MOCK_MODE } from "../api/api";
import { useAuth } from "../hooks/useAuth";
import { getInitials } from "../utils/formatters";

const ACCENT_BG = {
  indigo: "bg-indigo-100 text-indigo-700",
  emerald: "bg-emerald-100 text-emerald-700",
  sky: "bg-sky-100 text-sky-700",
  amber: "bg-amber-100 text-amber-700",
  violet: "bg-violet-100 text-violet-700",
  rose: "bg-rose-100 text-rose-700",
};

/* All keyframes live here so the component works without touching tailwind config. */
const SIDEBAR_CSS = `
@keyframes wr-item-in {
  from { opacity: 0; transform: translateX(-14px); }
  to   { opacity: 1; transform: translateX(0); }
}
@keyframes wr-glow-drift {
  0%, 100% { transform: translate(0, 0) scale(1); }
  50%      { transform: translate(24px, 18px) scale(1.15); }
}
@keyframes wr-shimmer {
  from { background-position: -200% 0; }
  to   { background-position: 200% 0; }
}
@keyframes wr-ping {
  0%       { transform: scale(1); opacity: .7; }
  80%,100% { transform: scale(2.6); opacity: 0; }
}
@keyframes wr-bar-in {
  from { transform: scaleY(0); }
  to   { transform: scaleY(1); }
}

.wr-item-in   { animation: wr-item-in .45s cubic-bezier(.22,1,.36,1) both; }
.wr-glow      { animation: wr-glow-drift 14s ease-in-out infinite; }
.wr-ping      { animation: wr-ping 2.2s cubic-bezier(0,0,.2,1) infinite; }
.wr-bar-in    { animation: wr-bar-in .3s cubic-bezier(.22,1,.36,1) both; transform-origin: center; }
.wr-skeleton  {
  background: linear-gradient(90deg, rgba(51,65,85,.45) 25%, rgba(71,85,105,.6) 50%, rgba(51,65,85,.45) 75%);
  background-size: 200% 100%;
  animation: wr-shimmer 1.4s linear infinite;
}

.wr-scroll { scrollbar-width: thin; scrollbar-color: rgba(100,116,139,.4) transparent; }
.wr-scroll::-webkit-scrollbar { width: 6px; }
.wr-scroll::-webkit-scrollbar-thumb { background: rgba(100,116,139,.4); border-radius: 999px; }

@media (prefers-reduced-motion: reduce) {
  .wr-item-in, .wr-glow, .wr-ping, .wr-bar-in, .wr-skeleton { animation: none !important; }
}
`;

function NavItem({ to, end, icon: Icon, label, onNavigate }) {
  return (
    <NavLink
      to={to}
      end={end}
      onClick={onNavigate}
      className={({ isActive }) =>
        `group relative flex items-center gap-3 overflow-hidden rounded-xl px-3 py-2.5 text-sm font-medium transition-all duration-300 ${
          isActive
            ? "bg-gradient-to-r from-indigo-600 to-indigo-500 text-white shadow-lg shadow-indigo-900/40"
            : "text-slate-300 hover:translate-x-1 hover:bg-slate-800/80 hover:text-white"
        }`
      }
    >
      {({ isActive }) => (
        <>
          {isActive ? (
            <span className="wr-bar-in absolute top-2 bottom-2 left-0 w-1 rounded-r-full bg-white/90" />
          ) : null}
          <Icon className="h-4 w-4 shrink-0 transition-transform duration-300 group-hover:scale-110" />
          <span>{label}</span>
        </>
      )}
    </NavLink>
  );
}

export function AppLayout({
  children,
  breadcrumbs = [],
  headerActions = null,
  onOpenNewClient = null,
}) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [clients, setClients] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [clientQuery, setClientQuery] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);
  const { clientId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { user, logout } = useAuth();

  useEffect(() => {
    if (!user?.uid) {
      setClients([]);
      setLoaded(false);
      setClientQuery("");
      return undefined;
    }
    let active = true;
    setClients([]);
    setLoaded(false);
    clientsApi
      .list()
      .then((data) => {
        if (active) {
          setClients(data);
          setLoaded(true);
        }
      })
      .catch(() => {
        // Sidebar quick switcher is non-critical; page views handle errors explicitly.
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [location.pathname, user?.uid, user?.organizationId]);

  async function handleLogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await logout();
      navigate("/login", { replace: true });
    } finally {
      setLoggingOut(false);
    }
  }

  // Close the mobile drawer with Escape.
  useEffect(() => {
    if (!sidebarOpen) return undefined;
    const onKey = (e) => e.key === "Escape" && setSidebarOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sidebarOpen]);

  const filteredSidebarClients = clients.filter((client) =>
    client.name.toLowerCase().includes(clientQuery.trim().toLowerCase())
  );

  const closeSidebar = () => setSidebarOpen(false);

  const sidebarContent = (
    <div className="relative flex h-full flex-col overflow-hidden bg-slate-900 text-slate-100">
      {/* Ambient glow */}
      <div
        aria-hidden="true"
        className="wr-glow pointer-events-none absolute -top-24 -left-20 h-64 w-64 rounded-full bg-indigo-600/25 blur-3xl"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-24 -bottom-24 h-56 w-56 rounded-full bg-violet-600/10 blur-3xl"
      />

      <div className="relative z-10 flex h-full flex-col">
        {/* Brand */}
        <div className="flex h-16 items-center justify-between border-b border-slate-800/80 px-5">
          <Link to="/clients" className="group flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-600 text-white shadow-lg shadow-indigo-900/50 transition-transform duration-500 group-hover:-rotate-12 group-hover:scale-110">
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
            onClick={closeSidebar}
            className="rounded-lg p-1.5 text-slate-400 transition-all duration-200 hover:rotate-90 hover:bg-slate-800 hover:text-white focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:outline-none lg:hidden"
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
            <NavItem
              to="/clients"
              end
              icon={LayoutDashboard}
              label="Clients Overview"
              onNavigate={closeSidebar}
            />
            {clientId ? (
              <NavItem
                to={`/clients/${clientId}/reports/new`}
                icon={Plus}
                label="New Work Report"
                onNavigate={closeSidebar}
              />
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
                  closeSidebar();
                  onOpenNewClient();
                }}
                className="group inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-indigo-300 transition-colors hover:bg-indigo-500/20 hover:text-white focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:outline-none"
              >
                <Plus className="h-3 w-3 transition-transform duration-300 group-hover:rotate-90" />
                Add
              </button>
            ) : null}
          </div>

          <div className="px-2 pb-2">
            <div className="group relative">
              <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-slate-400 transition-colors duration-200 group-focus-within:text-indigo-400" />
              <input
                type="text"
                value={clientQuery}
                onChange={(e) => setClientQuery(e.target.value)}
                placeholder="Jump to client..."
                className="w-full rounded-xl border border-slate-700/80 bg-slate-800/70 py-2 pr-3 pl-8 text-xs text-slate-100 placeholder-slate-400 transition-all duration-300 focus:border-indigo-500 focus:bg-slate-800 focus:shadow-[0_0_0_3px_rgba(99,102,241,0.2)] focus:outline-none"
              />
            </div>
          </div>

          <div className="wr-scroll flex-1 space-y-1 overflow-y-auto px-1 pb-4">
            {/* Loading skeletons */}
            {!loaded
              ? Array.from({ length: 5 }).map((_, i) => (
                  <div
                    key={i}
                    className="wr-skeleton h-11 rounded-xl"
                    style={{ opacity: 1 - i * 0.15 }}
                  />
                ))
              : null}

            {filteredSidebarClients.map((client, idx) => {
              const isSelected = client.id === clientId;
              const avatarTone =
                ACCENT_BG[client.accentColor] || ACCENT_BG.indigo;
              return (
                <Link
                  key={client.id}
                  to={`/clients/${client.id}`}
                  onClick={closeSidebar}
                  style={{ animationDelay: `${Math.min(idx, 12) * 40}ms` }}
                  className={`wr-item-in group relative flex items-center justify-between rounded-xl px-2.5 py-2 text-sm transition-all duration-300 focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:outline-none ${
                    isSelected
                      ? "bg-slate-800 text-white shadow-md shadow-black/20 ring-1 ring-indigo-500/60"
                      : "text-slate-300 hover:translate-x-1 hover:bg-slate-800/70 hover:text-white"
                  }`}
                >
                  {isSelected ? (
                    <span className="wr-bar-in absolute top-2 bottom-2 left-0 w-0.5 rounded-full bg-indigo-400" />
                  ) : null}
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[11px] font-bold transition-transform duration-300 group-hover:scale-110 group-hover:-rotate-3 ${avatarTone}`}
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
                    className={`h-3.5 w-3.5 shrink-0 transition-all duration-300 ${
                      isSelected
                        ? "translate-x-0.5 text-indigo-400"
                        : "text-slate-500 opacity-0 group-hover:translate-x-0.5 group-hover:text-slate-300 group-hover:opacity-100"
                    }`}
                  />
                </Link>
              );
            })}

            {loaded && filteredSidebarClients.length === 0 ? (
              <div className="wr-item-in px-3 py-6 text-center text-xs text-slate-500">
                No matching clients
              </div>
            ) : null}
          </div>
        </div>

        {/* Footer Authenticated Profile / Account Menu & Logout */}
        <div className="border-t border-slate-800/80 p-3 space-y-2">
          {user ? (
            <div className="rounded-xl bg-slate-800/70 p-2.5">
              <div className="flex items-center gap-2.5">
                {user.photoUrl ? (
                  <img
                    src={user.photoUrl}
                    alt={user.name || user.email || "User avatar"}
                    className="h-8 w-8 shrink-0 rounded-full object-cover ring-1 ring-slate-700"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-indigo-500/25 text-xs font-bold text-indigo-200 ring-1 ring-indigo-500/40">
                    {getInitials(user.name || user.email || "User")}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <p className="truncate text-xs font-semibold text-white">
                      {user.name || user.email?.split("@")[0] || "Account"}
                    </p>
                    {user.role === "super_admin" ? (
                      <span
                        title="Verified Super Admin"
                        className="inline-flex shrink-0 items-center gap-0.5 rounded bg-indigo-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-indigo-200 ring-1 ring-indigo-400/30"
                      >
                        <ShieldCheck className="h-2.5 w-2.5" />
                        Admin
                      </span>
                    ) : null}
                  </div>
                  <p className="truncate text-[11px] text-slate-400">
                    {user.email}
                  </p>
                  {user.organizationName ? (
                    <p className="truncate text-[10px] font-medium text-indigo-300/90">
                      {user.organizationName}
                    </p>
                  ) : null}
                </div>
              </div>

              <div className="mt-2.5 flex items-center justify-between border-t border-slate-700/70 pt-2">
                <span className="inline-flex items-center gap-1.5 text-[10px] font-medium text-slate-400">
                  <span className="inline-flex h-2 w-2 rounded-full bg-emerald-400" />
                  {IS_MOCK_MODE ? "Mock API" : "Live API"}
                </span>
                <button
                  type="button"
                  onClick={handleLogout}
                  disabled={loggingOut}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-300 transition-colors hover:bg-slate-700/80 hover:text-white disabled:opacity-50"
                >
                  <LogOut className="h-3 w-3" />
                  {loggingOut ? "Signing out..." : "Logout"}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-slate-50 text-slate-900">
      <style>{SIDEBAR_CSS}</style>

      {/* Desktop Sidebar */}
      <aside className="sticky top-0 hidden h-screen w-68 shrink-0 lg:block">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer (always mounted so it can slide in and out) */}
      <div
        className={`fixed inset-0 z-40 lg:hidden ${
          sidebarOpen ? "pointer-events-auto" : "pointer-events-none"
        }`}
        aria-hidden={!sidebarOpen}
      >
        <div
          className={`absolute inset-0 bg-slate-950/60 backdrop-blur-xs transition-opacity duration-300 ${
            sidebarOpen ? "opacity-100" : "opacity-0"
          }`}
          onClick={closeSidebar}
        />
        <div
          className={`absolute inset-y-0 left-0 w-72 max-w-[85vw] shadow-2xl transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
            sidebarOpen ? "translate-x-0" : "-translate-x-full"
          }`}
        >
          {sidebarContent}
        </div>
      </div>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Navigation Bar */}
        <header className="sticky top-0 z-20 flex h-16 shrink-0 items-center justify-between gap-4 border-b border-slate-200 bg-white/95 px-4 backdrop-blur-sm sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              className="rounded-lg border border-slate-200 p-2 text-slate-600 transition-colors hover:bg-slate-100 lg:hidden"
              aria-label="Open navigation menu"
            >
              <Menu className="h-5 w-5" />
            </button>

            <nav
              aria-label="Breadcrumb"
              className="flex min-w-0 items-center gap-1.5 text-sm"
            >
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
                  <span
                    key={`${crumb.label}-${idx}`}
                    className="flex min-w-0 items-center gap-1.5"
                  >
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