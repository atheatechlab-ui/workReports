import { Router } from "express";
import axios from "axios";

const ALLOWED_IMAGE_HOST_SUFFIXES = [
  "lookaside.fbsbx.com",
  "fbcdn.net",
  "cdninstagram.com",
  "fbsbx.com",
];

export function isAllowedThumbnailHost(hostname = "") {
  const lower = String(hostname).trim().toLowerCase();
  return ALLOWED_IMAGE_HOST_SUFFIXES.some(
    (suffix) => lower === suffix || lower.endsWith(`.${suffix}`)
  );
}

export function createMediaRouter(options = {}) {
  const router = Router();
  const http =
    options.httpClient ||
    axios.create({
      timeout: 12000,
      maxRedirects: 3,
      maxContentLength: 5 * 1024 * 1024,
    });

  async function fetchThumbnailWithRetry(targetUrl, isLookaside) {
    const requestConfig = {
      responseType: "arraybuffer",
      headers: {
        "User-Agent": isLookaside
          ? "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)"
          : "Mozilla/5.0",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      },
      validateStatus: (status) => status >= 200 && status < 400,
    };

    try {
      return await http.get(targetUrl, requestConfig);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return http.get(targetUrl, requestConfig);
    }
  }

  router.get("/thumbnail", async (req, res) => {
    const rawUrl = String(req.query.url || "").trim();
    if (!rawUrl) {
      return res.status(400).json({ success: false, error: "url is required" });
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return res.status(400).json({ success: false, error: "Invalid URL" });
    }

    if (parsed.protocol !== "https:" || !isAllowedThumbnailHost(parsed.hostname)) {
      return res.status(400).json({
        success: false,
        error: "Unsupported or non-HTTPS thumbnail host",
      });
    }

    const isLookaside = parsed.hostname.toLowerCase().includes("lookaside.fbsbx.com");
    try {
      const upstream = await fetchThumbnailWithRetry(
        parsed.toString(),
        isLookaside
      );

      const contentType = String(upstream.headers?.["content-type"] || "")
        .split(";")[0]
        .trim()
        .toLowerCase();

      if (!contentType.startsWith("image/")) {
        return res
          .status(404)
          .json({ success: false, error: "Thumbnail image unavailable" });
      }

      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      return res.send(Buffer.from(upstream.data));
    } catch {
      return res
        .status(404)
        .json({ success: false, error: "Thumbnail fetch failed" });
    }
  });

  return router;
}
