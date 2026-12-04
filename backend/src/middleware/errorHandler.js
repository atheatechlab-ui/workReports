export function notFoundHandler(req, res) {
  req.applyCorsHeaders?.(req, res);
  res.status(404).json({
    success: false,
    error: `Route not found: ${req.method} ${req.originalUrl}`,
  });
}

export function errorHandler(err, req, res, _next) {
  req.applyCorsHeaders?.(req, res);
  let statusCode = err?.statusCode || err?.status || 500;
  let message = err?.message || "Internal server error";

  if (err?.name === "MulterError") {
    statusCode = 400;
    if (err.code === "LIMIT_FILE_SIZE") {
      message = "Uploaded file exceeds the 25MB maximum size limit.";
    }
  } else if (err?.name === "ValidationError") {
    statusCode = 400;
  } else if (err?.name === "CastError") {
    statusCode = 400;
    message = `Invalid identifier for ${err.path || "resource"}.`;
  } else if (err?.code === 11000) {
    statusCode = 409;
    message = "Duplicate resource conflict.";
  }

  if (statusCode >= 500) {
    console.error("[WorkReports API Error]:", err);
  }

  res.status(statusCode).json({
    success: false,
    error: message,
  });
}
