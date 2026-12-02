import {
  CheckCircle2,
  Clock,
  AlertTriangle,
  FileEdit,
  Eye,
  CalendarClock,
} from "lucide-react";

const STATUS_MAP = {
  Published: {
    classes: "border-emerald-200 bg-emerald-50 text-emerald-700",
    dot: "bg-emerald-500",
    Icon: CheckCircle2,
  },
  Approved: {
    classes: "border-emerald-200 bg-emerald-50 text-emerald-700",
    dot: "bg-emerald-500",
    Icon: CheckCircle2,
  },
  Draft: {
    classes: "border-amber-200 bg-amber-50 text-amber-700",
    dot: "bg-amber-500",
    Icon: FileEdit,
  },
  "In Review": {
    classes: "border-amber-200 bg-amber-50 text-amber-700",
    dot: "bg-amber-500",
    Icon: Eye,
  },
  Scheduled: {
    classes: "border-indigo-200 bg-indigo-50 text-indigo-700",
    dot: "bg-indigo-500",
    Icon: CalendarClock,
  },
  Active: {
    classes: "border-emerald-200 bg-emerald-50 text-emerald-700",
    dot: "bg-emerald-500",
    Icon: CheckCircle2,
  },
  Onboarding: {
    classes: "border-sky-200 bg-sky-50 text-sky-700",
    dot: "bg-sky-500",
    Icon: Clock,
  },
  Paused: {
    classes: "border-slate-200 bg-slate-100 text-slate-600",
    dot: "bg-slate-400",
    Icon: Clock,
  },
  Completed: {
    classes: "border-emerald-200 bg-emerald-50 text-emerald-700",
    dot: "bg-emerald-500",
    Icon: CheckCircle2,
  },
  Blocked: {
    classes: "border-rose-200 bg-rose-50 text-rose-700",
    dot: "bg-rose-500",
    Icon: AlertTriangle,
  },
};

export function StatusBadge({ status, showIcon = false, size = "sm" }) {
  const config = STATUS_MAP[status] || {
    classes: "border-slate-200 bg-slate-100 text-slate-700",
    dot: "bg-slate-400",
    Icon: Clock,
  };
  const IconComponent = config.Icon;
  const padding =
    size === "md"
      ? "px-3 py-1 text-xs font-semibold"
      : "px-2.5 py-0.5 text-[11px] font-medium";

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border whitespace-nowrap ${padding} ${config.classes}`}
    >
      {showIcon ? (
        <IconComponent className="h-3.5 w-3.5 shrink-0" />
      ) : (
        <span className={`h-1.5 w-1.5 rounded-full ${config.dot}`} />
      )}
      {status}
    </span>
  );
}
