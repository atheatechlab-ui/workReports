export function formatDate(dateString) {
  if (!dateString) return "—";
  const parsed = new Date(
    String(dateString).includes("T") ? dateString : `${dateString}T00:00:00`
  );
  if (Number.isNaN(parsed.getTime())) return dateString;
  return parsed.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function formatDateHeading(dateString) {
  if (!dateString) return "Undated";
  const parsed = new Date(
    String(dateString).includes("T") ? dateString : `${dateString}T00:00:00`
  );
  if (Number.isNaN(parsed.getTime())) return dateString;
  return parsed.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function formatDateTime(isoString) {
  if (!isoString) return "—";
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return isoString;
  return parsed.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Formats a metric value while strictly preserving unavailable (null/undefined)
 * metrics as "—" instead of fabricating 0.
 */
function isSocialPostUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return (
      host === "instagram.com" ||
      host.endsWith(".instagram.com") ||
      host === "instagr.am" ||
      host === "facebook.com" ||
      host.endsWith(".facebook.com") ||
      host === "fb.watch"
    );
  } catch {
    return false;
  }
}

export function resolveThumbnailUrl(rawUrl, postUrl = "") {
  const apiBase = (import.meta.env.VITE_API_URL || "/api").replace(/\/+$/, "");
  const isMock = import.meta.env.VITE_USE_MOCK === "true";
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";

  if (trimmed) {
    if (trimmed.startsWith("/") || trimmed.startsWith("data:image/")) {
      return trimmed;
    }

    try {
      const parsed = new URL(trimmed);
      if (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        Boolean(parsed.hostname)
      ) {
        if (isMock) return trimmed;
        const host = parsed.hostname.toLowerCase();
        const needsProxy =
          host === "lookaside.fbsbx.com" ||
          host.endsWith(".lookaside.fbsbx.com") ||
          host === "fbcdn.net" ||
          host.endsWith(".fbcdn.net") ||
          host === "cdninstagram.com" ||
          host.endsWith(".cdninstagram.com") ||
          host === "fbsbx.com" ||
          host.endsWith(".fbsbx.com");

        if (parsed.protocol === "https:" && needsProxy) {
          return `${apiBase}/media/thumbnail?url=${encodeURIComponent(trimmed)}`;
        }
        return trimmed;
      }
    } catch {
      // Malformed stored URL (e.g. "https:") — fall back via postUrl below
    }
  }

  const trimmedPostUrl = typeof postUrl === "string" ? postUrl.trim() : "";
  if (!isMock && trimmedPostUrl && isSocialPostUrl(trimmedPostUrl)) {
    return `${apiBase}/media/thumbnail?postUrl=${encodeURIComponent(trimmedPostUrl)}`;
  }

  return "";
}

export function decodeDisplayText(rawText) {
  if (!rawText || typeof rawText !== "string") return "";
  let text = rawText;

  if (/\\u[0-9a-fA-F]{4}|\\n|\\"|\\\//.test(text)) {
    try {
      const escaped = text
        .replace(/\\/g, "\\\\")
        .replace(/\\\\u([0-9a-fA-F]{4})/g, "\\u$1")
        .replace(/\\\\n/g, "\\n")
        .replace(/\\\\r/g, "\\r")
        .replace(/\\\\t/g, "\\t")
        .replace(/\\\\"/g, '\\"')
        .replace(/\\\\\//g, "\\/")
        .replace(/"/g, '\\"')
        .replace(/\\\\\\"/g, '\\"');
      text = JSON.parse(`"${escaped}"`);
    } catch {
      text = text
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, '"')
        .replace(/\\\//g, "/")
        .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
          String.fromCharCode(Number.parseInt(hex, 16))
        );
    }
  }

  return text
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#0*39;|&apos;/gi, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#([0-9]{1,7});/gi, (_, numStr) => {
      const code = Number.parseInt(numStr, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hexStr) => {
      const code = Number.parseInt(hexStr, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .trim();
}

export function formatMetric(value) {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  const num = Number(value);
  if (Number.isNaN(num)) return "—";
  if (num >= 1000000) {
    return `${(num / 1000000).toFixed(1)}M`;
  }
  if (num >= 10000) {
    return `${(num / 1000).toFixed(1)}K`;
  }
  return num.toLocaleString("en-US");
}

export function getInitials(name = "") {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() || "")
    .join("");
}

export function calculateReportStats(entries = []) {
  const agg = entries.reduce(
    (acc, entry) => {
      acc.totalEntries += 1;
      if (typeof entry.views === "number") {
        acc.viewsSum += entry.views;
        acc.hasViews = true;
      }
      if (typeof entry.likes === "number") {
        acc.likesSum += entry.likes;
        acc.hasLikes = true;
      }
      if (typeof entry.shares === "number") {
        acc.sharesSum += entry.shares;
        acc.hasShares = true;
      }
      if (typeof entry.comments === "number") {
        acc.commentsSum += entry.comments;
        acc.hasComments = true;
      }
      if (entry.category === "Reel") acc.reelsCount += 1;
      if (entry.category === "Static Post") acc.staticCount += 1;
      return acc;
    },
    {
      totalEntries: 0,
      viewsSum: 0,
      likesSum: 0,
      sharesSum: 0,
      commentsSum: 0,
      hasViews: false,
      hasLikes: false,
      hasShares: false,
      hasComments: false,
      reelsCount: 0,
      staticCount: 0,
    }
  );

  return {
    totalEntries: agg.totalEntries,
    totalViews: agg.hasViews ? agg.viewsSum : null,
    totalLikes: agg.hasLikes ? agg.likesSum : null,
    totalShares: agg.hasShares ? agg.sharesSum : null,
    totalComments: agg.hasComments ? agg.commentsSum : null,
    reelsCount: agg.reelsCount,
    staticCount: agg.staticCount,
  };
}

function escapeCsvCell(value) {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportEntriesToCsv(entries, filename = "daily-work.csv") {
  const headers = [
    "Deliverable/Post",
    "URL",
    "Date",
    "Category",
    "Team Member",
    "Page/Post ID",
    "Page",
    "Views",
    "Likes",
    "Shares",
    "Comments",
    "Status",
  ];

  const rows = entries.map((entry) => [
    entry.deliverable || "",
    entry.postUrl || entry.url || "",
    entry.date || "",
    entry.category || "",
    entry.member || "",
    entry.pagePostId || "",
    entry.page || "",
    typeof entry.views === "number" ? entry.views : "",
    typeof entry.likes === "number" ? entry.likes : "",
    typeof entry.shares === "number" ? entry.shares : "",
    typeof entry.comments === "number" ? entry.comments : "",
    entry.status || "",
  ]);

  const csvContent = [headers, ...rows]
    .map((row) => row.map(escapeCsvCell).join(","))
    .join("\r\n");

  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.setAttribute("download", filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
