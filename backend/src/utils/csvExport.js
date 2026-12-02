function escapeCsvCell(value) {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function serializeWorkEntriesToCsv(entries = []) {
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
    "Metric Status",
    "Data Source",
    "Last Updated At",
  ];

  const rows = entries.map((entry) => [
    entry.deliverable || "",
    entry.postUrl || entry.normalizedUrl || "",
    entry.date || "",
    entry.category || "",
    entry.member || "",
    entry.pagePostId || "",
    entry.page || "",
    entry.views ?? "",
    entry.likes ?? "",
    entry.shares ?? "",
    entry.comments ?? "",
    entry.status || "",
    entry.metricStatus || "",
    entry.dataSource || "",
    entry.lastUpdatedAt ? new Date(entry.lastUpdatedAt).toISOString() : "",
  ]);

  return [headers, ...rows]
    .map((row) => row.map(escapeCsvCell).join(","))
    .join("\r\n");
}
