import { useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FileSpreadsheet,
  Link2,
  ListPlus,
  Plus,
  Upload,
  X,
} from "lucide-react";
import { buildMockWorkEntryFromUrl } from "../api/api";
import { WORK_CATEGORIES, WORK_STATUSES } from "../data/mockData";

const TABS = [
  { id: "one_link", label: "One Link", Icon: Link2 },
  { id: "bulk_paste", label: "Bulk Paste", Icon: ListPlus },
  { id: "csv_xlsx", label: "CSV / XLSX", Icon: FileSpreadsheet },
];

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function AddWorkForm({ onClose, onSubmitImport }) {
  const [activeTab, setActiveTab] = useState("one_link");
  const [defaultDate, setDefaultDate] = useState(() =>
    new Date().toISOString().slice(0, 10)
  );
  const [defaultCategory, setDefaultCategory] = useState(WORK_CATEGORIES[0]);
  const [defaultStatus, setDefaultStatus] = useState(WORK_STATUSES[0]);

  const [singleUrl, setSingleUrl] = useState("");
  const [bulkText, setBulkText] = useState("");

  const fileInputRef = useRef(null);
  const [selectedFile, setSelectedFile] = useState(null);
  const [fileError, setFileError] = useState("");

  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const singlePreview = useMemo(() => {
    if (!isValidHttpUrl(singleUrl)) return null;
    return buildMockWorkEntryFromUrl(singleUrl, {
      date: defaultDate,
      category: defaultCategory,
      status: defaultStatus,
    });
  }, [singleUrl, defaultDate, defaultCategory, defaultStatus]);

  const bulkStats = useMemo(() => {
    const lines = bulkText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const valid = lines.filter(isValidHttpUrl);
    const invalid = lines.filter((line) => !isValidHttpUrl(line));
    return { total: lines.length, valid, invalid };
  }, [bulkText]);

  function handleTabChange(nextTab) {
    setActiveTab(nextTab);
    setError("");
  }

  function handleFileChange(event) {
    const file = event.target.files?.[0];
    setError("");
    setFileError("");

    if (!file) {
      setSelectedFile(null);
      return;
    }

    const lowerName = file.name.toLowerCase();
    const isAllowed =
      lowerName.endsWith(".csv") ||
      lowerName.endsWith(".xlsx") ||
      lowerName.endsWith(".xls");

    if (!isAllowed) {
      setSelectedFile(file);
      setFileError(
        "Unsupported file type. Please select a .csv, .xlsx, or .xls file."
      );
      return;
    }

    if (file.size === 0) {
      setSelectedFile(file);
      setFileError("The selected file is empty (0 bytes).");
      return;
    }

    if (file.size > 25 * 1024 * 1024) {
      setSelectedFile(file);
      setFileError("File exceeds the 25MB upload limit.");
      return;
    }

    setSelectedFile(file);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");

    let importRequest = null;

    if (activeTab === "one_link") {
      if (!singleUrl.trim()) {
        setError("Please enter a Post or Reel URL.");
        return;
      }
      if (!isValidHttpUrl(singleUrl)) {
        setError("Please enter a valid http:// or https:// URL.");
        return;
      }
      importRequest = {
        mode: "one_link",
        url: singleUrl.trim(),
        defaultDate,
        defaultCategory,
        defaultStatus,
      };
    } else if (activeTab === "bulk_paste") {
      if (bulkStats.total === 0) {
        setError("Paste at least one Post/Reel URL (one per line).");
        return;
      }
      if (bulkStats.total > 20000) {
        setError("Bulk paste supports up to 20,000 URLs per import.");
        return;
      }
      importRequest = {
        mode: "bulk_paste",
        urlsText: bulkText,
        defaultDate,
        defaultCategory,
        defaultStatus,
      };
    } else if (activeTab === "csv_xlsx") {
      if (!selectedFile) {
        setError("Please select a .csv, .xlsx, or .xls file.");
        return;
      }
      if (fileError) {
        setError(fileError);
        return;
      }
      importRequest = {
        mode: "file",
        file: selectedFile,
        defaultDate,
        defaultCategory,
        defaultStatus,
      };
    }

    setSubmitting(true);
    try {
      await onSubmitImport(importRequest);
      onClose();
    } catch (err) {
      setError(err.message || "Failed to queue work import.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-work-modal-title"
        className="w-full max-w-xl rounded-2xl border border-slate-200 bg-white shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
              <Plus className="h-4 w-4" />
            </div>
            <div>
              <h2
                id="add-work-modal-title"
                className="text-sm font-bold text-slate-900"
              >
                Add Work
              </h2>
              <p className="text-[11px] text-slate-500">
                Queue single URL, bulk paste, or CSV/XLSX imports (up to 20,000 URLs)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            aria-label="Close Add Work modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="border-b border-slate-100 bg-slate-50/70 px-5 pt-2.5">
          <div className="flex gap-1.5">
            {TABS.map(({ id, label, Icon }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => handleTabChange(id)}
                  className={`inline-flex items-center gap-1.5 rounded-t-lg border-b-2 px-3 py-2 text-xs font-semibold transition-colors ${
                    active
                      ? "border-indigo-600 bg-white text-indigo-600"
                      : "border-transparent text-slate-500 hover:text-slate-800"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 px-5 py-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11px] font-semibold text-slate-700">
                Default date
              </label>
              <input
                type="date"
                value={defaultDate}
                onChange={(e) => setDefaultDate(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-semibold text-slate-700">
                Default category
              </label>
              <select
                value={defaultCategory}
                onChange={(e) => setDefaultCategory(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
              >
                {WORK_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-semibold text-slate-700">
                Default status
              </label>
              <select
                value={defaultStatus}
                onChange={(e) => setDefaultStatus(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
              >
                {WORK_STATUSES.map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {activeTab === "one_link" ? (
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-[11px] font-semibold text-slate-700">
                  Post/Reel URL
                </label>
                <input
                  type="url"
                  value={singleUrl}
                  onChange={(e) => {
                    setSingleUrl(e.target.value);
                    if (error) setError("");
                  }}
                  placeholder="https://www.instagram.com/reel/C9xK2pLm8Q/"
                  autoFocus
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs text-slate-900 placeholder-slate-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
                />
              </div>

              {singlePreview ? (
                <div className="rounded-lg border border-indigo-100 bg-indigo-50/60 p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-indigo-950">
                      {singlePreview.platform} · {singlePreview.category}
                    </span>
                    <span className="rounded bg-white px-2 py-0.5 font-mono text-[10px] text-indigo-700 ring-1 ring-indigo-200">
                      {singlePreview.pagePostId}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-indigo-700">
                    Metrics will be fetched asynchronously by the backend worker after queuing.
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}

          {activeTab === "bulk_paste" ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-[11px] font-semibold text-slate-700">
                  Post / Reel URLs (one per line)
                </label>
                <span className="text-[11px] text-slate-500 tabular-nums">
                  {bulkStats.total.toLocaleString("en-US")} line
                  {bulkStats.total === 1 ? "" : "s"}
                  {bulkStats.invalid.length > 0
                    ? ` · ${bulkStats.invalid.length} non-URL (will report as failed)`
                    : ""}
                </span>
              </div>
              <textarea
                rows={5}
                value={bulkText}
                onChange={(e) => {
                  setBulkText(e.target.value);
                  if (error) setError("");
                }}
                placeholder={
                  "https://www.instagram.com/reel/DC9xK2pLm8Q/\nhttps://www.instagram.com/p/DC9xP9vRt2L/"
                }
                className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-xs text-slate-900 placeholder-slate-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
              />
            </div>
          ) : null}

          {activeTab === "csv_xlsx" ? (
            <div className="space-y-3">
              <div
                onClick={() => fileInputRef.current?.click()}
                className="flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-slate-200 bg-slate-50/70 px-4 py-6 text-center transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
              >
                <Upload className="h-6 w-6 text-indigo-500" />
                <p className="mt-2 text-xs font-semibold text-slate-800">
                  {selectedFile
                    ? selectedFile.name
                    : "Click to select a .csv or .xlsx file"}
                </p>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  Supports .csv, .xlsx, or .xls up to 20,000 rows (25MB max)
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,.xlsx,.xls"
                  onChange={handleFileChange}
                  className="hidden"
                />
              </div>

              {fileError ? (
                <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{fileError}</span>
                </div>
              ) : selectedFile ? (
                <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                  <span>
                    Ready to upload{" "}
                    <span className="font-semibold">{selectedFile.name}</span> (
                    {(selectedFile.size / 1024).toFixed(1)} KB).
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60"
            >
              <Plus className="h-3.5 w-3.5" />
              {submitting ? "Queuing..." : "Add Work"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function AddWorkModal({ isOpen, onClose, onSubmitImport }) {
  if (!isOpen) return null;
  return <AddWorkForm onClose={onClose} onSubmitImport={onSubmitImport} />;
}
