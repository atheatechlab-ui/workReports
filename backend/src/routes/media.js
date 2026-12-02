import { Router } from "express";
import axios from "axios";
import { metaApiService as defaultMetaService } from "../services/metaApiService.js";

const ALLOWED_IMAGE_HOST_SUFFIXES = [
  "lookaside.fbsbx.com",
  "fbcdn.net",
  "cdninstagram.com",
  "fbsbx.com",
];

const ALLOWED_POST_HOST_SUFFIXES = [
  "instagram.com",
  "instagr.am",
  "facebook.com",
  "fb.watch",
];

const POST_THUMB_CACHE_TTL_MS = 30 * 60 * 1000;
const POST_THUMB_CACHE_MAX = 1000;

export function isAllowedThumbnailHost(hostname = "") {
  const lower = String(hostname).trim().toLowerCase();
  return ALLOWED_IMAGE_HOST_SUFFIXES.some(
    (suffix) => lower === suffix || lower.endsWith(`.${suffix}`)
  );
}

export function isAllowedSocialPostHost(hostname = "") {
  const lower = String(hostname).trim().toLowerCase();
  return ALLOWED_POST_HOST_SUFFIXES.some(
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
  const resolvePostThumbnail =
    options.resolvePostThumbnail ||
    ((postUrl) => defaultMetaService.fetchPublicThumbnailUrl(postUrl));
  const postThumbCache = new Map();
  const pendingPostLookups = new Map();

  function getCachedPostThumb(key) {
    const entry = postThumbCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      postThumbCache.delete(key);
      return null;
    }
    return entry.url;
  }

  function setCachedPostThumb(key, url) {
    if (postThumbCache.has(key)) {
      postThumbCache.delete(key);
    } else if (postThumbCache.size >= POST_THUMB_CACHE_MAX) {
      const oldest = postThumbCache.keys().next().value;
      if (oldest !== undefined) postThumbCache.delete(oldest);
    }
    postThumbCache.set(key, {
      url,
      expiresAt: Date.now() + POST_THUMB_CACHE_TTL_MS,
    });
  }

  async function resolveLiveThumbnailForPost(postUrl) {
    const cached = getCachedPostThumb(postUrl);
    if (cached !== null) return cached;

    if (pendingPostLookups.has(postUrl)) {
      return pendingPostLookups.get(postUrl);
    }

    const promise = (async () => {
      try {
        const resolved = String((await resolvePostThumbnail(postUrl)) || "").trim();
        if (resolved) {
          setCachedPostThumb(postUrl, resolved);
        }
        return resolved;
      } finally {
        pendingPostLookups.delete(postUrl);
      }
    })();

    pendingPostLookups.set(postUrl, promise);
    return promise;
  }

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
    const rawPostUrl = String(req.query.postUrl || "").trim();

    if (!rawUrl && !rawPostUrl) {
      return res
        .status(400)
        .json({ success: false, error: "url or postUrl is required" });
    }

    let targetUrl = "";
    let cacheKeyToEvict = "";

    if (rawUrl) {
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return res.status(400).json({ success: false, error: "Invalid URL" });
      }

      if (
        parsed.protocol !== "https:" ||
        !isAllowedThumbnailHost(parsed.hostname)
      ) {
        return res.status(400).json({
          success: false,
          error: "Unsupported or non-HTTPS thumbnail host",
        });
      }
      targetUrl = parsed.toString();
    } else {
      let parsedPost;
      try {
        parsedPost = new URL(rawPostUrl);
      } catch {
        return res
          .status(400)
          .json({ success: false, error: "Invalid postUrl" });
      }

      if (
        (parsedPost.protocol !== "https:" && parsedPost.protocol !== "http:") ||
        !isAllowedSocialPostHost(parsedPost.hostname)
      ) {
        return res.status(400).json({
          success: false,
          error: "Unsupported postUrl host",
        });
      }

      const normalizedPostUrl = parsedPost.toString();
      cacheKeyToEvict = normalizedPostUrl;
      try {
        const resolved = await resolveLiveThumbnailForPost(normalizedPostUrl);
        if (!resolved) {
          return res
            .status(404)
            .json({ success: false, error: "Thumbnail image unavailable" });
        }
        const resolvedParsed = new URL(resolved);
        if (
          resolvedParsed.protocol !== "https:" ||
          !isAllowedThumbnailHost(resolvedParsed.hostname)
        ) {
          postThumbCache.delete(cacheKeyToEvict);
          return res
            .status(404)
            .json({ success: false, error: "Thumbnail image unavailable" });
        }
        targetUrl = resolvedParsed.toString();
      } catch {
        return res
          .status(404)
          .json({ success: false, error: "Thumbnail resolution failed" });
      }
    }

    const isLookaside = targetUrl.toLowerCase().includes("lookaside.fbsbx.com");
    try {
      const upstream = await fetchThumbnailWithRetry(targetUrl, isLookaside);

      const contentType = String(upstream.headers?.["content-type"] || "")
        .split(";")[0]
        .trim()
        .toLowerCase();

      if (!contentType.startsWith("image/")) {
        if (cacheKeyToEvict) postThumbCache.delete(cacheKeyToEvict);
        return res
          .status(404)
          .json({ success: false, error: "Thumbnail image unavailable" });
      }

      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      return res.send(Buffer.from(upstream.data));
    } catch {
      if (cacheKeyToEvict) postThumbCache.delete(cacheKeyToEvict);
      return res
        .status(404)
        .json({ success: false, error: "Thumbnail fetch failed" });
    }
  });

  return router;
}
