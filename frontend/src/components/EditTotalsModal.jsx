import { useState } from "react";
import { RotateCcw, SlidersHorizontal, X } from "lucide-react";
import { decodeDisplayText, formatMetric } from "../utils/formatters";

const TOTAL_FIELDS = [
  { key: "totalViews", label: "Total Views" },
  { key: "totalLikes", label: "Total Likes" },
  { key: "totalComments", label: "Total Comments" },
  { key: "totalShares", label: "Total Shares" },
];

function getCalculatedValue(report, field) {
  const calc = report?.calculatedStats || report?.stats || {};
  const val = calc[field];
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function getInitialTotalString(report, field) {
  const overrideVal = report?.metricOverrides?.[field];
  if (typeof overrideVal === "number" && Number.isFinite(overrideVal)) {
    return String(overrideVal);
  }
  const effectiveVal = report?.stats?.[field];
  if (typeof effectiveVal === "number" && Number.isFinite(effectiveVal)) {
    return String(effectiveVal);
  }
  const calcVal = getCalculatedValue(report, field);
  return typeof calcVal === "number" ? String(calcVal) : "";
}

function EditTotalsForm({ report, onClose, onSave }) {
  const initialStrings = {
    totalViews: getInitialTotalString(report, "totalViews"),
    totalLikes: getInitialTotalString(report, "totalLikes"),
    totalComments: getInitialTotalString(report, "totalComments"),
    totalShares: getInitialTotalString(report, "totalShares"),
  };

  const [values, setValues] = useState(initialStrings);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const hasChanges = TOTAL_FIELDS.some(({ key }) => {
    const cur = values[key].trim();
    const init = initialStrings[key].trim();
    return cur !== init || Boolean(values[`_restore_${key}`]);
  });

  function handleRestoreOriginal(field) {
    setValues((prev) => ({
      ...prev,
      [field]: "",
      [`_restore_${field}`]: true,
    }));
    if (error) setError("");
  }

  async function handleSubmit(e) {
    e.preventDefault();

    const payload = {};
    for (const { key, label } of TOTAL_FIELDS) {
      const trimmed = values[key].trim();
      const hadOverride =
        typeof report?.metricOverrides?.[key] === "number" &&
        Number.isFinite(report.metricOverrides[key]);
      const explicitlyRestored = Boolean(values[`_restore_${key}`]);
      const changed =
        trimmed !== initialStrings[key].trim() || explicitlyRestored;

      if (!changed) continue;

      if (trimmed === "") {
        if (hadOverride || explicitlyRestored || initialStrings[key].trim() !== "") {
          payload[key] = null;
        }
        continue;
      }

      if (!/^\d+$/.test(trimmed)) {
        setError(
          `${label} must be a non-negative whole number (or click Restore Original).`
        );
        return;
      }

      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        setError(`${label} must be a valid non-negative integer.`);
        return;
      }

      payload[key] = parsed;
    }

    if (Object.keys(payload).length === 0) {
      onClose();
      return;
    }

    setSaving(true);
    try {
      await onSave(report, payload);
      onClose();
    } catch (err) {
      setError(err.message || "Could not update report totals.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-totals-title"
        className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
              <SlidersHorizontal className="h-4 w-4" />
            </div>
            <div>
              <h2
                id="edit-totals-title"
                className="text-base font-semibold text-slate-900"
              >
                Edit Report Totals
              </h2>
              <p className="text-xs text-slate-500">
                Override summary totals for {decodeDisplayText(report.title) || "this report"} without modifying deliverable rows.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close edit totals dialog"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5">
          {error ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
              {error}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            {TOTAL_FIELDS.map(({ key, label }) => {
              const calculatedVal = getCalculatedValue(report, key);
              const overrideVal = report?.metricOverrides?.[key];
              const isOverridden =
                typeof overrideVal === "number" && Number.isFinite(overrideVal);
              const willRestore = Boolean(values[`_restore_${key}`]);

              return (
                <div
                  key={key}
                  className="rounded-xl border border-slate-200 bg-white p-3"
                >
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label
                      htmlFor={`edit-total-${key}`}
                      className="text-xs font-semibold text-slate-700"
                    >
                      {label}
                    </label>
                    {isOverridden && !willRestore ? (
                      <button
                        type="button"
                        onClick={() => handleRestoreOriginal(key)}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 hover:text-indigo-700"
                        title="Restore automatically calculated total"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Restore Original
                      </button>
                    ) : null}
                  </div>
                  <input
                    id={`edit-total-${key}`}
                    name={key}
                    type="number"
                    min="0"
                    step="1"
                    inputMode="numeric"
                    placeholder="—"
                    value={values[key]}
                    onChange={(e) => {
                      const next = e.target.value;
                      setValues((prev) => ({
                        ...prev,
                        [key]: next,
                        [`_restore_${key}`]: false,
                      }));
                      if (error) setError("");
                    }}
                    className="w-full rounded-lg border border-slate-200 px-3 py-1.5 text-sm font-medium text-slate-900 tabular-nums focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
                  />
                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500 tabular-nums">
                    <span>
                      Calculated:{" "}
                      <strong className="font-semibold text-slate-700">
                        {formatMetric(calculatedVal)}
                      </strong>
                    </span>
                    {willRestore ? (
                      <span className="font-medium text-emerald-700">
                        Will restore calculated
                      </span>
                    ) : isOverridden ? (
                      <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">
                        Edited
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>

          <p className="text-[11px] leading-relaxed text-slate-500">
            Leave unchanged fields untouched. Click{" "}
            <strong className="font-semibold text-slate-700">
              Restore Original
            </strong>{" "}
            or clear an edited field to revert to the automatically calculated total.
          </p>

          <div className="flex items-center justify-end gap-2.5 border-t border-slate-100 pt-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || !hasChanges}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {saving ? "Saving..." : "Save Totals"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function EditTotalsModal({ report, onClose, onSave }) {
  if (!report) return null;
  return (
    <EditTotalsForm
      key={report.id}
      report={report}
      onClose={onClose}
      onSave={onSave}
    />
  );
}
