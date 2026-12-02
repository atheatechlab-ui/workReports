import { parse as parseCsvSync } from "csv-parse/sync";
import XLSX from "xlsx";

const URL_COLUMN_CANDIDATES = [
  "url",
  "link",
  "posturl",
  "post_url",
  "post link",
  "reel url",
  "social url",
];

function extractRowFromObject(obj) {
  const normalizedEntries = Object.entries(obj || {}).map(([key, val]) => [
    String(key).trim().toLowerCase(),
    val,
  ]);

  let url = "";
  for (const [key, val] of normalizedEntries) {
    if (URL_COLUMN_CANDIDATES.includes(key) && val) {
      url = String(val).trim();
      break;
    }
  }

  // Fallback: look for the first http/https cell if column header wasn't standard
  if (!url) {
    for (const [, val] of normalizedEntries) {
      const str = String(val ?? "").trim();
      if (/^https?:\/\//i.test(str) || /(instagram\.com|facebook\.com|fb\.watch)/i.test(str)) {
        url = str;
        break;
      }
    }
  }

  const map = Object.fromEntries(normalizedEntries);
  return {
    url,
    date: map.date ? String(map.date).trim() : "",
    category: map.category || map.posttype || map.type ? String(map.category || map.posttype || map.type).trim() : "",
    status: map.status ? String(map.status).trim() : "",
    member: map.member || map.teammember || map["team member"] ? String(map.member || map.teammember || map["team member"]).trim() : "",
    deliverable: map.deliverable || map.title || map.caption ? String(map.deliverable || map.title || map.caption).trim() : "",
    page: map.page || map.pagename ? String(map.page || map.pagename).trim() : "",
  };
}

/**
 * Parses uploaded CSV or XLSX/XLS buffer into normalized row objects.
 */
export function parseSpreadsheetBuffer(buffer, filename = "", maxRows = 20000) {
  if (!buffer || buffer.length === 0) {
    throw Object.assign(new Error("Uploaded file is empty."), { statusCode: 400 });
  }

  const lower = String(filename).toLowerCase();
  const isCsv = lower.endsWith(".csv");
  const isXlsx = lower.endsWith(".xlsx") || lower.endsWith(".xls");

  if (!isCsv && !isXlsx) {
    throw Object.assign(
      new Error("Unsupported file format. Only .csv, .xlsx, and .xls are accepted."),
      { statusCode: 400 }
    );
  }

  let rawObjects = [];

  if (isCsv) {
    const text = buffer.toString("utf8").replace(/^\uFEFF/, "").trim();
    if (!text) {
      throw Object.assign(new Error("CSV file contains no data."), { statusCode: 400 });
    }

    const rawRows = parseCsvSync(text, {
      skip_empty_lines: true,
      relax_column_count: true,
      trim: true,
    });

    if (rawRows.length === 0) {
      throw Object.assign(new Error("CSV file contains no rows."), { statusCode: 400 });
    }

    const firstRowLower = rawRows[0].map((c) => String(c).trim().toLowerCase());
    const hasHeader = firstRowLower.some(
      (cell) =>
        URL_COLUMN_CANDIDATES.includes(cell) ||
        ["date", "category", "status", "member", "deliverable"].includes(cell)
    );

    if (hasHeader) {
      const headers = rawRows[0].map((h, i) => String(h || `col_${i}`).trim());
      rawObjects = rawRows.slice(1).map((cells) => {
        const obj = {};
        headers.forEach((h, idx) => {
          obj[h] = cells[idx] ?? "";
        });
        return obj;
      });
    } else {
      rawObjects = rawRows.map((cells) => ({
        url: cells[0] ?? "",
        date: cells[1] ?? "",
        category: cells[2] ?? "",
        status: cells[3] ?? "",
      }));
    }
  } else {
    const workbook = XLSX.read(buffer, { type: "buffer", cellDates: false });
    const firstSheetName = workbook.SheetNames[0];
    if (!firstSheetName) {
      throw Object.assign(new Error("Spreadsheet has no worksheets."), { statusCode: 400 });
    }
    const sheet = workbook.Sheets[firstSheetName];
    rawObjects = XLSX.utils.sheet_to_json(sheet, { defval: "" });
  }

  if (rawObjects.length === 0) {
    throw Object.assign(
      new Error("Spreadsheet contains headers but zero data rows."),
      { statusCode: 400 }
    );
  }

  if (rawObjects.length > maxRows) {
    throw Object.assign(
      new Error(
        `Import exceeds maximum limit of ${maxRows.toLocaleString("en-US")} rows (found ${rawObjects.length.toLocaleString("en-US")}).`
      ),
      { statusCode: 400 }
    );
  }

  const parsedRows = rawObjects
    .map((obj, index) => ({
      rowIndex: index + 1,
      ...extractRowFromObject(obj),
    }))
    .filter((row) => row.url !== "");

  if (parsedRows.length === 0) {
    throw Object.assign(
      new Error(
        "No URLs found in the uploaded file. Include a 'url' or 'link' column."
      ),
      { statusCode: 400 }
    );
  }

  return {
    sourceType: isCsv ? "csv" : "xlsx",
    rows: parsedRows,
  };
}
