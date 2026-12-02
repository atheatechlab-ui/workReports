export function StatCard({ label, value, subtext, icon: IconComponent, tone = "indigo" }) {
  const toneClasses = {
    indigo: "bg-indigo-50 text-indigo-600",
    emerald: "bg-emerald-50 text-emerald-600",
    sky: "bg-sky-50 text-sky-600",
    amber: "bg-amber-50 text-amber-600",
    slate: "bg-slate-100 text-slate-600",
  };

  return (
    <div className="rounded-xl border border-slate-200/90 bg-white p-4 shadow-xs">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-slate-500">{label}</p>
          <p className="mt-1 text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
            {value}
          </p>
          {subtext ? (
            <p className="mt-1 text-xs text-slate-500">{subtext}</p>
          ) : null}
        </div>
        {IconComponent ? (
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${
              toneClasses[tone] || toneClasses.indigo
            }`}
          >
            <IconComponent className="h-5 w-5" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
