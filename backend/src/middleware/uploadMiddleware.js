import multer from "multer";

const ALLOWED_EXTENSIONS = [".csv", ".xlsx", ".xls"];

export const uploadSpreadsheet = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25MB max for 20,000-row spreadsheets
    files: 1,
  },
  fileFilter: (req, file, cb) => {
    const name = String(file.originalname || "").toLowerCase();
    const valid = ALLOWED_EXTENSIONS.some((ext) => name.endsWith(ext));
    if (!valid) {
      return cb(
        Object.assign(
          new Error(
            "Invalid file type. Only .csv, .xlsx, and .xls files are allowed."
          ),
          { statusCode: 400 }
        )
      );
    }
    return cb(null, true);
  },
});
