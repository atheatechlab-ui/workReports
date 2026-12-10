import { createHash } from "crypto";
import axios from "axios";
import { env, isTestRuntime } from "../config/env.js";
import {
  extractInstagramShortcode,
  isInstagramShareUrl,
  normalizeSocialUrl,
} from "../utils/urlNormalizer.js";
import { computeMetaUsageCooldownMs, sleep } from "../utils/rateLimiter.js";
import {
  InstagramGridService,
  cleanInstagramUsername,
  extractInstagramUsernameFromHtml,
} from "./instagramGridService.js";
import { ApifyTokenManager, apifyTokenManager } from "./apifyTokenManager.js";

const TRANSIENT_META_CODES = new Set([1, 2, 4, 17, 32, 613]);
const PERMANENT_META_CODES = new Set([10, 100, 190, 200, 299, 803]);
const NON_RETRYABLE_TOKEN_AUTH_CODES = new Set([
  "META_TOKEN_EXPIRED",
  "META_PAGE_ROLE_OR_2FA_REQUIRED",
  "META_OAUTH_ERROR",
  "META_PERMANENT_10",
  "META_PERMANENT_200",
]);

function hashTokenKey(token = "") {
  if (!token) return "anon";
  return createHash("sha256").update(String(token)).digest("hex").slice(0, 16);
}

export function isNonRetryableTokenAuthError(classified) {
  return Boolean(
    classified &&
      !classified.retryable &&
      NON_RETRYABLE_TOKEN_AUTH_CODES.has(classified.code)
  );
}

function setBoundedCache(map, key, value, maxEntries = 20) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

export class MetaFetchError extends Error {
  constructor(
    message,
    { code = "META_ERROR", retryable = false, statusCode = null } = {}
  ) {
    super(message);
    this.name = "MetaFetchError";
    this.code = code;
    this.retryable = retryable;
    this.statusCode = statusCode;
  }
}

export function classifyAxiosOrMetaError(err) {
  if (err instanceof MetaFetchError) return err;

  const status = err?.response?.status ?? null;
  const graphError = err?.response?.data?.error;

  if (graphError) {
    const graphCode = Number(graphError.code);
    const subcode = Number(graphError.error_subcode || 0);
    const message = graphError.message || "Meta Graph API error";

    if (TRANSIENT_META_CODES.has(graphCode) || status === 429) {
      return new MetaFetchError(message, {
        code: `META_RATE_OR_TEMP_${graphCode}`,
        retryable: true,
        statusCode: status,
      });
    }

    if (graphCode === 190) {
      if (
        subcode === 492 ||
        /administrator, editor, or moderator|Two Factor Authentication/i.test(
          message
        )
      ) {
        return new MetaFetchError(
          `Meta Page role or 2FA permission required: ${message}`,
          {
            code: "META_PAGE_ROLE_OR_2FA_REQUIRED",
            retryable: false,
            statusCode: status,
          }
        );
      }
      if (subcode === 463 || /\bexpired\b/i.test(message)) {
        return new MetaFetchError(
          `Meta access token expired: ${message}`,
          {
            code: "META_TOKEN_EXPIRED",
            retryable: false,
            statusCode: status,
          }
        );
      }
      return new MetaFetchError(`Meta OAuth error: ${message}`, {
        code: "META_OAUTH_ERROR",
        retryable: false,
        statusCode: status,
      });
    }

    if (
      PERMANENT_META_CODES.has(graphCode) ||
      status === 400 ||
      status === 403 ||
      status === 404
    ) {
      return new MetaFetchError(message, {
        code: `META_PERMANENT_${graphCode || status || "ERR"}`,
        retryable: false,
        statusCode: status,
      });
    }
  }

  const netCode = err?.code || "";
  if (
    [
      "ECONNRESET",
      "ETIMEDOUT",
      "ECONNABORTED",
      "ENOTFOUND",
      "EAI_AGAIN",
    ].includes(netCode) ||
    status === 429 ||
    (status !== null && status >= 500)
  ) {
    return new MetaFetchError(err?.message || "Transient network/API error", {
      code: netCode || `HTTP_${status}`,
      retryable: true,
      statusCode: status,
    });
  }

  return new MetaFetchError(
    err?.message || "Permanent metric retrieval failure",
    {
      code: netCode || `HTTP_${status || "ERR"}`,
      retryable: false,
      statusCode: status,
    }
  );
}

function hashSeed(input = "") {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function parseExactInteger(str) {
  if (str === null || str === undefined || str === "") return null;
  const cleaned = String(str).trim().replace(/,/g, "");
  if (/[kmKM]/.test(cleaned)) return null;
  const n = Number.parseInt(cleaned, 10);
  return Number.isNaN(n) ? null : n;
}

function cleanHtmlText(str) {
  if (!str) return "";
  return String(str)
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

function decodeJsonStringLiteral(raw = "") {
  if (!raw) return "";
  try {
    return JSON.parse(`"${raw}"`).trim();
  } catch {
    return cleanHtmlText(
      String(raw)
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "")
        .replace(/\\([/"\\])/g, "$1")
        .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
          String.fromCharCode(Number.parseInt(hex, 16))
        )
    );
  }
}

export function sanitizeThumbnailUrl(rawUrl = "") {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const cleaned = cleanHtmlText(
    rawUrl
      .trim()
      .replace(/\\u0026/gi, "&")
      .replace(/\\+\//g, "/")
      .replace(/\\/g, "")
  );
  if (!cleaned) return "";
  try {
    const parsed = new URL(cleaned);
    if (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      Boolean(parsed.hostname)
    ) {
      return parsed.toString();
    }
  } catch {
    // Reject truncated values like "https:" or non-URL strings
  }
  return "";
}

function toPublicFacebookFetchUrl(postUrl = "") {
  try {
    const parsed = new URL(
      postUrl.startsWith("http") ? postUrl : `https://${postUrl}`
    );
    const host = parsed.hostname.toLowerCase();
    if (
      host === "facebook.com" ||
      host === "m.facebook.com" ||
      host === "mbasic.facebook.com" ||
      host === "web.facebook.com" ||
      host === "lm.facebook.com"
    ) {
      parsed.hostname = "www.facebook.com";
    }
    return parsed.toString();
  } catch {
    return postUrl;
  }
}

function sameFacebookPermalink(urlA = "", urlB = "") {
  if (!urlA || !urlB) return false;
  try {
    const a = new URL(urlA.startsWith("http") ? urlA : `https://${urlA}`);
    const b = new URL(urlB.startsWith("http") ? urlB : `https://${urlB}`);
    const pathA = a.pathname.replace(/\/+$/, "").toLowerCase();
    const pathB = b.pathname.replace(/\/+$/, "").toLowerCase();
    if (pathA && pathA === pathB) {
      const storyA = a.searchParams.get("story_fbid") || a.searchParams.get("fbid") || "";
      const storyB = b.searchParams.get("story_fbid") || b.searchParams.get("fbid") || "";
      if (!storyA && !storyB) return true;
      if (storyA && storyA === storyB) return true;
    }
  } catch {
    // fallback below
  }
  return false;
}

export function extractFacebookTarget(postUrl = "") {
  try {
    const parsed = new URL(
      postUrl.startsWith("http") ? postUrl : `https://${postUrl}`
    );
    const parts = parsed.pathname.split("/").filter(Boolean);
    const ignoreSegments = new Set([
      "reel",
      "reels",
      "watch",
      "videos",
      "video",
      "posts",
      "photos",
      "photo",
      "photo.php",
      "share",
      "story.php",
      "permalink.php",
    ]);

    const pageHandle =
      parts.length > 0 && !ignoreSegments.has(parts[0].toLowerCase())
        ? parts[0]
        : null;

    const ownerPageId = parsed.searchParams.get("id") || null;

    const videoId =
      parsed.searchParams.get("v") ||
      postUrl.match(/\/(?:videos|reel|reels)\/(\d+)/i)?.[1] ||
      null;

    const fbid = parsed.searchParams.get("fbid") || null;
    const isPhotoUrl =
      /\/photo(?:\.php)?(?:\/|$)/i.test(parsed.pathname) ||
      /\/photos\//i.test(parsed.pathname);

    const postId =
      parsed.searchParams.get("story_fbid") ||
      fbid ||
      videoId ||
      parts[parts.length - 1] ||
      null;

    return { pageHandle, ownerPageId, postId, videoId, fbid, isPhotoUrl };
  } catch {
    return {
      pageHandle: null,
      ownerPageId: null,
      postId: null,
      videoId: null,
      fbid: null,
      isPhotoUrl: false,
    };
  }
}

function extractMetaTagContent(html = "", names = []) {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const forward = html.match(
      new RegExp(
        `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
        "i"
      )
    );
    if (forward?.[1]) return forward[1];
    const reversed = html.match(
      new RegExp(
        `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
        "i"
      )
    );
    if (reversed?.[1]) return reversed[1];
  }
  return "";
}

function escapeRegExp(str = "") {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlaceholderFacebookHeading(text = "") {
  const normalized = String(text || "").trim().toLowerCase();
  return (
    !normalized ||
    normalized === "facebook" ||
    normalized === "video" ||
    normalized === "watch" ||
    normalized === "popular videos" ||
    normalized === "related videos"
  );
}

function extractInstagramJsonMetrics(
  html = "",
  { isReel = false, isCanonicalPage = false, shortcode = "" } = {}
) {
  let targetHtml = html;
  if (isCanonicalPage && shortcode) {
    const scMatch = html.match(
      new RegExp(`(?:\\\\*"|")shortcode(?:\\\\*"|")\\s*:\\s*(?:\\\\*"|")${escapeRegExp(shortcode)}(?:\\\\*"|")`, "i")
    );
    if (scMatch && scMatch.index !== undefined) {
      const start = Math.max(0, scMatch.index - 400);
      const end = Math.min(html.length, scMatch.index + 2400);
      targetHtml = html.slice(start, end);
    }
  }

  // On full canonical HTML pages, global JS bundles include "video_duration" / "clips" strings
  // unrelated to the requested /p/ Static Post; only trust script markers on embeds or scoped shortcode blocks.
  // Carousel posts (/p/ with GraphSidecar) may have child video slides ("is_video":true) while remaining Static Posts.
  const hasClipsProductType =
    targetHtml.includes('"product_type":"clips"') ||
    targetHtml.includes('\\"product_type\\":\\"clips\\"');
  const isSidecarCarousel =
    targetHtml.includes("GraphSidecar") ||
    targetHtml.includes("edge_sidecar_to_children");
  const hasExplicitVideoViews =
    /(?:\\*"|")video_view_count(?:\\*"|")\s*:\s*(\d+)/i.test(targetHtml);
  const isSingleEmbedVideo =
    !isCanonicalPage &&
    !isSidecarCarousel &&
    (targetHtml.includes('"is_video":true') ||
      targetHtml.includes('\\"is_video\\":true')) &&
    (hasExplicitVideoViews ||
      /(?:\\*"|")video_duration(?:\\*"|")\s*:\s*[1-9]/i.test(targetHtml));

  const canDetectReelFromHtml = !isCanonicalPage || targetHtml !== html;
  const detectedReel =
    isReel ||
    (canDetectReelFromHtml && (hasClipsProductType || isSingleEmbedVideo));

  let views = null;
  let likes = null;
  let comments = null;
  let pageName = "";
  let thumbnail = "";
  let caption = "";

  // Strict JSON key:digits matchers — reject :null instead of scanning downstream into caption unicode (\u2019 -> 2019)
  if (detectedReel && (canDetectReelFromHtml || isReel)) {
    const viewMatch =
      targetHtml.match(/(?:\\*"|")video_view_count(?:\\*"|")\s*:\s*(\d+)/i) ||
      targetHtml.match(/(?:\\*"|")play_count(?:\\*"|")\s*:\s*(\d+)/i) ||
      targetHtml.match(/(?:\\*"|")ig_play_count(?:\\*"|")\s*:\s*(\d+)/i);
    if (viewMatch) views = Number.parseInt(viewMatch[1], 10);
  }

  const likesHiddenByCreator =
    /likes? are hidden|like_and_view_counts_disabled["\\]*:\s*true/i.test(
      targetHtml
    );

  if (canDetectReelFromHtml || isReel) {
    const likeMatch =
      targetHtml.match(
        /(?:\\*"|")edge_liked_by(?:\\*"|")\s*:\s*\{\s*(?:\\*"|")count(?:\\*"|")\s*:\s*(-?\d+)/i
      ) ||
      targetHtml.match(/(?:\\*"|")like_count(?:\\*"|")\s*:\s*(-?\d+)/i);
    if (likeMatch) {
      const parsedLikes = Number.parseInt(likeMatch[1], 10);
      if (parsedLikes > 0) {
        likes = parsedLikes;
      } else if (parsedLikes === 0 && !likesHiddenByCreator) {
        if (!isCanonicalPage) {
          const domLikeMatch = html.match(
            /<a[^>]+data-log-event=["']likeCountClick["'][^>]*>\s*([\d,]+)\s*likes?\s*<\/a>/i
          );
          likes = domLikeMatch ? parseExactInteger(domLikeMatch[1]) : 0;
        } else {
          likes = 0;
        }
      }
    } else if (!isCanonicalPage) {
      const domLikeMatch = html.match(
        /<a[^>]+data-log-event=["']likeCountClick["'][^>]*>\s*([\d,]+)\s*likes?\s*<\/a>/i
      );
      if (domLikeMatch) likes = parseExactInteger(domLikeMatch[1]);
    }

    const commentMatch =
      targetHtml.match(
        /(?:\\*"|")edge_media_to_comment(?:\\*"|")\s*:\s*\{\s*(?:\\*"|")count(?:\\*"|")\s*:\s*(\d+)/i
      ) ||
      targetHtml.match(/(?:\\*"|")comment_count(?:\\*"|")\s*:\s*(\d+)/i);
    if (commentMatch) {
      comments = Number.parseInt(commentMatch[1], 10);
    } else if (!isCanonicalPage) {
      const domCommentMatch = html.match(
        /<a[^>]+data-log-event=["']captionCommentsClick["'][^>]*>\s*(?:View all\s+)?([\d,]+)\s*comments?\s*<\/a>/i
      );
      if (domCommentMatch) {
        comments = parseExactInteger(domCommentMatch[1]);
      }
    }
  }

  const ownerMatch = targetHtml.match(
    /(?:\\*"|")username(?:\\*"|")\s*:\s*(?:\\*"|")([a-zA-Z0-9_.]+)/i
  );
  if (ownerMatch) pageName = `@${ownerMatch[1]}`;

  const displayUrlMatch =
    targetHtml.match(
      /display_url(?:\\*"|")\s*:\s*(?:\\*"|")(https?(?::\\*\/\\*\/)[^"\s<>]+?)(?:\\*"|")/i
    ) ||
    targetHtml.match(
      /thumbnail_url(?:\\*"|")\s*:\s*(?:\\*"|")(https?(?::\\*\/\\*\/)[^"\s<>]+?)(?:\\*"|")/i
    ) ||
    html.match(
      /<img[^>]+class=["'][^"']*EmbeddedMediaImage[^"']*["'][^>]+src=["']([^"']+)["']/i
    ) ||
    html.match(
      /<img[^>]+src=["']([^"']+)["'][^>]+class=["'][^"']*EmbeddedMediaImage[^"']*["']/i
    );
  if (displayUrlMatch?.[1]) {
    thumbnail = sanitizeThumbnailUrl(displayUrlMatch[1]);
  }

  const captionJsonMatch = targetHtml.match(
    /edge_media_to_caption[\s\S]{0,200}?"text"\s*:\s*"((?:[^"\\]|\\.)*)"/i
  );
  if (captionJsonMatch?.[1]) {
    caption = decodeJsonStringLiteral(captionJsonMatch[1]);
  } else if (!isCanonicalPage) {
    const captionDivMatch = html.match(
      /<div[^>]+class=["'][^"']*Caption["'][^>]*>([\s\S]*?)<\/div>/i
    );
    if (captionDivMatch) {
      caption = cleanHtmlText(
        captionDivMatch[1]
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
      );
    }
  }

  return {
    isReel: detectedReel,
    views,
    likes,
    likesHidden: likesHiddenByCreator,
    comments,
    pageName,
    thumbnail,
    caption,
  };
}

export class MetaApiService {
  constructor(options = {}) {
    this.apiVersion = options.apiVersion || env.meta.apiVersion || "v19.0";
    this.authFailCacheTtlMs = options.authFailCacheTtlMs ?? 5 * 60 * 1000;
    this.mediaCacheTtlMs = options.mediaCacheTtlMs ?? 2 * 60 * 1000;
    this.pagesCacheTtlMs = options.pagesCacheTtlMs ?? 10 * 60 * 1000;
    this.http =
      options.httpClient ||
      axios.create({
        baseURL: `https://graph.facebook.com/${this.apiVersion}`,
        timeout: 10000,
        headers: { Accept: "application/json" },
      });
    this.publicHttp =
      options.publicHttpClient ||
      axios.create({
        timeout: 10000,
        maxRedirects: 5,
      });
    this.apifyManager =
      options.apifyManager ||
      (options.apifyHttpClient || options.apifyTokens
        ? new ApifyTokenManager({
            httpClient: options.apifyHttpClient,
            tokens: options.apifyTokens,
          })
        : apifyTokenManager);
    this.apifyHttpOverride = Boolean(
      options.apifyHttpClient || options.apifyManager
    );
    this.inMemoryAccessToken = "";
    this.managedPagesCache = new Map();
    this.pendingManagedPages = new Map();
    this.igAccountIdsCache = new Map();
    this.authFailureCache = new Map();
    this.igMediaIndexCache = new Map();
    this.pendingIgMediaFetches = new Map();
    this.fbFeedIndexCache = new Map();
    this.pendingFbFeedFetches = new Map();
    this.inFlightApifyBatches = new Map();
    this.shareUrlCache = new Map();
    this.instagramGridService =
      options.instagramGridService ||
      new InstagramGridService({
        httpClient: this.publicHttp,
        disableBrowser: Boolean(options.publicHttpClient),
      });
  }

  clearCaches() {
    this.managedPagesCache.clear();
    this.pendingManagedPages.clear();
    this.igAccountIdsCache.clear();
    this.authFailureCache.clear();
    this.igMediaIndexCache.clear();
    this.pendingIgMediaFetches.clear();
    this.fbFeedIndexCache.clear();
    this.pendingFbFeedFetches.clear();
    this.inFlightApifyBatches.clear();
    this.shareUrlCache.clear();
    this.apifyManager.clearHealthState();
  }

  getCachedAuthFailure(cacheKey) {
    const entry = this.authFailureCache.get(cacheKey);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.authFailureCache.delete(cacheKey);
      return null;
    }
    return entry.error;
  }

  cacheAuthFailure(cacheKey, classifiedError) {
    if (!classifiedError || classifiedError.retryable) return;
    setBoundedCache(
      this.authFailureCache,
      cacheKey,
      {
        error: classifiedError,
        expiresAt: Date.now() + this.authFailCacheTtlMs,
      },
      20
    );
  }

  getAccessToken() {
    return this.inMemoryAccessToken || env.meta.accessToken || "";
  }

  isConfigured() {
    return Boolean(this.getAccessToken());
  }

  async checkRateLimitHeaders(headers) {
    const cooldownMs = computeMetaUsageCooldownMs(headers);
    if (cooldownMs > 0) {
      await sleep(cooldownMs);
    }
  }

  async getManagedFacebookPages(token, stats = null) {
    if (!token) return [];
    const tokenKey = hashTokenKey(token);
    const cachedAuth = this.getCachedAuthFailure(`auth:${tokenKey}`);
    if (cachedAuth) {
      throw cachedAuth;
    }

    const cached = this.managedPagesCache.get(tokenKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.pages;
    }

    if (this.pendingManagedPages.has(tokenKey)) {
      return this.pendingManagedPages.get(tokenKey);
    }

    const fetchPromise = (async () => {
      try {
        if (stats) stats.graphCalls += 1;
        const response = await this.http.get("/me/accounts", {
          params: {
            fields:
              "id,name,username,access_token,instagram_business_account{id,username,name}",
            access_token: token,
          },
        });
        await this.checkRateLimitHeaders(response.headers);

        const pages = response.data?.data || [];
        setBoundedCache(
          this.managedPagesCache,
          tokenKey,
          { pages, expiresAt: Date.now() + this.pagesCacheTtlMs },
          20
        );
        return pages;
      } catch (err) {
        const classified = classifyAxiosOrMetaError(err);
        if (isNonRetryableTokenAuthError(classified)) {
          this.cacheAuthFailure(`auth:${tokenKey}`, classified);
        }
        throw classified;
      } finally {
        this.pendingManagedPages.delete(tokenKey);
      }
    })();

    this.pendingManagedPages.set(tokenKey, fetchPromise);
    return fetchPromise;
  }

  async getAuthorizedInstagramAccountIds(tokenOverride = null, stats = null) {
    if (env.meta.instagramAccountId) {
      return [env.meta.instagramAccountId];
    }

    const token = tokenOverride || this.getAccessToken();
    if (!token) return [];

    const tokenKey = hashTokenKey(token);
    const cached = this.igAccountIdsCache.get(tokenKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.ids;
    }

    try {
      const pages = await this.getManagedFacebookPages(token, stats);
      const ids = pages
        .map((item) => item.instagram_business_account?.id)
        .filter(Boolean);

      setBoundedCache(
        this.igAccountIdsCache,
        tokenKey,
        { ids, expiresAt: Date.now() + this.pagesCacheTtlMs },
        20
      );
      return ids;
    } catch (err) {
      throw classifyAxiosOrMetaError(err);
    }
  }

  /**
   * Primary entry point matching Workforce's hybrid approach:
   * 1. Try Official Meta Graph API when credentials are configured and not short-circuited.
   * 2. If Graph API rejects due to Page role/2FA, unlinked account, or third-party public post,
   *    fall back to live public SSR extraction (never fabricating missing metrics).
   * 3. Transient rate-limit/network errors are rethrown for worker backoff retries.
   */
  async fetchPostMetrics({
    normalizedUrl,
    platform,
    inferredCategory,
    pageName,
    pagePostId,
    stats = null,
    skipOptionalMetadata = false,
    allowApifyFallback = false,
  }) {
    if (env.meta.mockMode) {
      return this.buildMockResponse({
        normalizedUrl,
        platform,
        inferredCategory,
        pageName,
        pagePostId,
      });
    }

    let effectiveNormalizedUrl = normalizedUrl;
    let effectiveCategory = inferredCategory;
    let effectivePostId = pagePostId;
    let resolvedCanonicalUrl = "";
    let shareResolution = null;

    if (platform === "Instagram" && isInstagramShareUrl(normalizedUrl)) {
      shareResolution = await this.resolveInstagramShareUrl(normalizedUrl);
      effectiveNormalizedUrl = shareResolution.canonicalUrl;
      effectiveCategory = shareResolution.inferredCategory || inferredCategory;
      effectivePostId = shareResolution.shortcode || pagePostId;
      resolvedCanonicalUrl = shareResolution.canonicalUrl;
    }

    const token = this.getAccessToken();
    const tokenKey = token ? hashTokenKey(token) : "";
    let graphError = null;

    if (token) {
      const cachedTokenErr = this.getCachedAuthFailure(`auth:${tokenKey}`);
      const cachedPlatformErr =
        platform === "Instagram"
          ? this.getCachedAuthFailure(`ig:${tokenKey}`)
          : null;
      const shortCircuitErr = cachedTokenErr || cachedPlatformErr;

      if (shortCircuitErr) {
        if (stats) stats.graphShortCircuits += 1;
        graphError = shortCircuitErr;
      } else {
        try {
          if (platform === "Instagram") {
            const graphRes = await this.fetchInstagramGraphMetrics({
              normalizedUrl: effectiveNormalizedUrl,
              inferredCategory: effectiveCategory,
              pageName,
              pagePostId: effectivePostId,
              token,
              stats,
            });
            return resolvedCanonicalUrl
              ? { ...graphRes, canonicalUrl: resolvedCanonicalUrl }
              : graphRes;
          }
          if (platform === "Facebook") {
            return await this.fetchFacebookGraphMetrics({
              normalizedUrl,
              inferredCategory,
              pageName,
              pagePostId,
              token,
              stats,
            });
          }
        } catch (err) {
          const classified = classifyAxiosOrMetaError(err);
          if (classified.retryable) {
            throw classified;
          }
          if (isNonRetryableTokenAuthError(classified)) {
            this.cacheAuthFailure(`auth:${tokenKey}`, classified);
          } else if (
            platform === "Instagram" &&
            classified.code === "IG_ACCOUNT_NOT_LINKED"
          ) {
            this.cacheAuthFailure(`ig:${tokenKey}`, classified);
          }
          graphError = classified;
        }
      }
    }

    // Fallback to public extraction matching Workforce's metaApiService
    if (platform === "Facebook") {
      if (stats) stats.publicFallbacks += 1;
      return this.fetchFacebookPublic({
        postUrl: normalizedUrl,
        inferredCategory,
        pageName,
        pagePostId,
        graphError,
      });
    }

    if (platform === "Instagram") {
      if (stats) stats.publicFallbacks += 1;
      let publicResult = null;
      let publicError = null;
      try {
        publicResult = await this.fetchInstagramPublic({
          postUrl: effectiveNormalizedUrl,
          inferredCategory: effectiveCategory,
          pageName,
          pagePostId: effectivePostId,
          graphError,
          skipOptionalMetadata,
        });
      } catch (err) {
        publicError = err;
      }

      if (!publicResult && shareResolution?.apifyMetrics) {
        publicResult = {
          ...shareResolution.apifyMetrics,
          ...(resolvedCanonicalUrl ? { canonicalUrl: resolvedCanonicalUrl } : {}),
        };
        publicError = null;
      } else if (publicResult && shareResolution?.apifyMetrics) {
        const apifyFallback = shareResolution.apifyMetrics;
        const mergedViews =
          typeof publicResult.views === "number"
            ? publicResult.views
            : apifyFallback.views;
        const mergedLikes =
          typeof publicResult.likes === "number"
            ? publicResult.likes
            : apifyFallback.likes;
        const mergedComments =
          typeof publicResult.comments === "number"
            ? publicResult.comments
            : apifyFallback.comments;
        publicResult = {
          ...publicResult,
          caption: publicResult.caption || apifyFallback.caption || "",
          thumbnail: publicResult.thumbnail || apifyFallback.thumbnail || "",
          page:
            publicResult.page && publicResult.page !== "@instagram"
              ? publicResult.page
              : apifyFallback.page || publicResult.page,
          views: mergedViews,
          likes: mergedLikes,
          comments: mergedComments,
          metricDetails: {
            ...(publicResult.metricDetails || {}),
            ...(typeof publicResult.views !== "number" &&
            typeof apifyFallback.views === "number"
              ? { views: apifyFallback.metricDetails.views }
              : {}),
            ...(typeof publicResult.likes !== "number" &&
            typeof apifyFallback.likes === "number"
              ? { likes: apifyFallback.metricDetails.likes }
              : {}),
            ...(typeof publicResult.comments !== "number" &&
            typeof apifyFallback.comments === "number"
              ? { comments: apifyFallback.metricDetails.comments }
              : {}),
          },
          ...(resolvedCanonicalUrl ? { canonicalUrl: resolvedCanonicalUrl } : {}),
        };
      }

      const isLikelyReel =
        (publicResult?.category || effectiveCategory) === "Reel" ||
        /\/reel\//i.test(effectiveNormalizedUrl);
      const needsApifyViews =
        allowApifyFallback &&
        isLikelyReel &&
        (!publicResult ||
          typeof publicResult.views !== "number" ||
          !Number.isFinite(publicResult.views));

      if (needsApifyViews) {
        const shortcode =
          extractInstagramShortcode(effectiveNormalizedUrl) ||
          publicResult?.pagePostId ||
          effectivePostId ||
          "";
        if (shortcode) {
          const apifyLookup = await this.fetchInstagramReelsViaApify([
            { shortcode, postUrl: effectiveNormalizedUrl },
          ]);
          const matched = apifyLookup.resultsByShortcode.get(shortcode);
          if (matched && typeof matched.views === "number") {
            const now = new Date();
            if (publicResult) {
              const prevDetails = publicResult.metricDetails || {};
              return {
                ...publicResult,
                ...(resolvedCanonicalUrl ? { canonicalUrl: resolvedCanonicalUrl } : {}),
                views: matched.views,
                dataSource: matched.source,
                metricStatus:
                  publicResult.likes !== null && publicResult.comments !== null
                    ? "verified"
                    : "partial",
                metricDetails: {
                  ...prevDetails,
                  views: {
                    status: "verified",
                    reason: "",
                    source: matched.source,
                    contentId: shortcode,
                  },
                },
                fetchedAt: now,
                lastUpdatedAt: now,
              };
            }
            return {
              deliverable: `Instagram Reel (${shortcode})`,
              caption: "",
              thumbnail: "",
              category: "Reel",
              pagePostId: shortcode,
              ...(resolvedCanonicalUrl ? { canonicalUrl: resolvedCanonicalUrl } : {}),
              page: pageName || "@instagram",
              views: matched.views,
              likes: null,
              shares: null,
              comments: null,
              metricStatus: "partial",
              metricDetails: {
                views: {
                  status: "verified",
                  reason: "",
                  source: matched.source,
                  contentId: shortcode,
                },
                likes: { status: "unavailable", reason: "Like count unavailable." },
                shares: {
                  status: "unavailable",
                  reason: "Instagram does not expose share counts.",
                },
                comments: { status: "unavailable", reason: "Comment count unavailable." },
              },
              dataSource: matched.source,
              fetchedAt: now,
              lastUpdatedAt: now,
            };
          }
          if (
            publicResult &&
            apifyLookup.reason &&
            apifyLookup.errorCode !== "APIFY_DISABLED_IN_TEST"
          ) {
            const prevDetails = publicResult.metricDetails || {};
            publicResult = {
              ...publicResult,
              metricDetails: {
                ...prevDetails,
                views: {
                  ...(prevDetails.views || {}),
                  errorCode: apifyLookup.errorCode || prevDetails.views?.errorCode || "",
                  reason: prevDetails.views?.reason
                    ? `${prevDetails.views.reason} (Apify fallback: ${apifyLookup.reason})`
                    : apifyLookup.reason,
                },
              },
            };
          }
        }
      }

      if (publicError) {
        throw publicError;
      }
      if (publicResult && resolvedCanonicalUrl) {
        return { ...publicResult, canonicalUrl: resolvedCanonicalUrl };
      }
      return publicResult;
    }

    throw new MetaFetchError(`Unsupported platform: ${platform}`, {
      code: "UNSUPPORTED_PLATFORM",
      retryable: false,
    });
  }

  async getInstagramAccountMediaIndex(accountId, token, stats = null) {
    const cacheKey = `${hashTokenKey(token)}:${accountId}`;
    const cached = this.igMediaIndexCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      if (stats) stats.mediaCacheHits += 1;
      return cached;
    }

    if (this.pendingIgMediaFetches.has(cacheKey)) {
      return this.pendingIgMediaFetches.get(cacheKey);
    }

    const fetchPromise = (async () => {
      try {
        const items = [];
        const byShortcode = new Map();
        let afterCursor = null;

        for (let pageIdx = 0; pageIdx < 5; pageIdx += 1) {
          if (stats) stats.graphCalls += 1;
          const response = await this.http.get(`/${accountId}/media`, {
            params: {
              fields:
                "id,caption,media_type,media_product_type,permalink,shortcode,timestamp,like_count,comments_count,username,thumbnail_url,media_url,children{media_url,thumbnail_url}",
              limit: 100,
              ...(afterCursor ? { after: afterCursor } : {}),
              access_token: token,
            },
          });
          await this.checkRateLimitHeaders(response.headers);

          const pageItems = response.data?.data || [];
          for (const m of pageItems) {
            items.push(m);
            if (m.shortcode) {
              byShortcode.set(String(m.shortcode), m);
            }
          }

          afterCursor = response.data?.paging?.cursors?.after || null;
          if (!afterCursor || !response.data?.paging?.next) break;
        }

        const indexObj = {
          items,
          byShortcode,
          expiresAt: Date.now() + this.mediaCacheTtlMs,
        };
        setBoundedCache(this.igMediaIndexCache, cacheKey, indexObj, 10);
        return indexObj;
      } catch (err) {
        throw classifyAxiosOrMetaError(err);
      } finally {
        this.pendingIgMediaFetches.delete(cacheKey);
      }
    })();

    this.pendingIgMediaFetches.set(cacheKey, fetchPromise);
    return fetchPromise;
  }

  async fetchInstagramGraphMetrics({
    normalizedUrl,
    inferredCategory,
    pageName,
    pagePostId,
    token,
    stats = null,
  }) {
    const shortcode = extractInstagramShortcode(normalizedUrl) || pagePostId;
    if (!shortcode) {
      throw new MetaFetchError("Could not extract Instagram shortcode from URL.", {
        code: "INVALID_INSTAGRAM_URL",
        retryable: false,
      });
    }

    const accountIds = await this.getAuthorizedInstagramAccountIds(token, stats);
    if (accountIds.length === 0) {
      throw new MetaFetchError(
        "No authorized Instagram Business Account linked to token.",
        { code: "IG_ACCOUNT_NOT_LINKED", retryable: false }
      );
    }

    const lowerShortcode = shortcode.toLowerCase();
    for (const accountId of accountIds) {
      const indexObj = await this.getInstagramAccountMediaIndex(
        accountId,
        token,
        stats
      );
      const found =
        indexObj.byShortcode.get(shortcode) ||
        indexObj.items.find(
          (m) =>
            m.permalink && m.permalink.toLowerCase().includes(lowerShortcode)
        );

      if (!found) continue;

      const hasExplicitMediaType = Boolean(
        found.media_product_type || found.media_type
      );
      const isReel = hasExplicitMediaType
        ? found.media_product_type === "REELS" || found.media_type === "VIDEO"
        : inferredCategory === "Reel";
      const category = isReel ? "Reel" : "Static Post";

      const likes =
        typeof found.like_count === "number" ? found.like_count : null;
      const comments =
        typeof found.comments_count === "number" ? found.comments_count : null;
      const shares = null;

      let views = null;
      let viewsReason = isReel
        ? "Requires instagram_manage_insights permission or insights unavailable for this Reel."
        : "Views are not provided by the platform for static Instagram posts.";
      let viewsStatus = isReel ? "unavailable" : "not_applicable";

      // Query insights only for the native "views" metric; never substitute impressions/reach.
      try {
        if (stats) stats.graphCalls += 1;
        const insRes = await this.http.get(`/${found.id}/insights`, {
          params: { metric: "views", access_token: token },
        });
        await this.checkRateLimitHeaders(insRes.headers);
        const metricObj = insRes.data?.data?.find(
          (m) => m.name === "views" || m.name === "video_view_count"
        );
        const val = metricObj?.values?.[0]?.value;
        if (typeof val === "number") {
          views = val;
          viewsStatus = "verified";
          viewsReason = "";
        }
      } catch (insErr) {
        const classified = classifyAxiosOrMetaError(insErr);
        if (classified.retryable) throw classified;
        views = null;
        if (isReel) {
          viewsStatus = "unavailable";
          viewsReason = classified.message;
        }
      }

      const childThumb =
        found.children?.data?.[0]?.thumbnail_url ||
        found.children?.data?.[0]?.media_url ||
        "";
      const thumbnail = found.thumbnail_url || found.media_url || childThumb || "";
      const caption = found.caption || "";
      const now = new Date();
      return {
        deliverable:
          caption.split("\n")[0].slice(0, 120) || `${category} (${shortcode})`,
        caption,
        thumbnail,
        category,
        pagePostId: found.id || shortcode,
        page: found.username ? `@${found.username}` : pageName,
        views,
        likes,
        shares,
        comments,
        metricStatus:
          likes !== null || comments !== null || views !== null
            ? likes !== null && comments !== null && (!isReel || views !== null)
              ? "verified"
              : "partial"
            : "unavailable",
        metricDetails: {
          views: { status: viewsStatus, reason: viewsReason },
          likes: {
            status: likes !== null ? "verified" : "unavailable",
            reason:
              likes !== null
                ? ""
                : "Like count hidden or unavailable via Graph API.",
          },
          shares: {
            status: "unavailable",
            reason: "Instagram Graph API does not expose post share counts.",
          },
          comments: {
            status: comments !== null ? "verified" : "unavailable",
            reason:
              comments !== null
                ? ""
                : "Comment count unavailable via Graph API.",
          },
        },
        dataSource: "Meta Graph API",
        fetchedAt: now,
        lastUpdatedAt: now,
      };
    }

    throw new MetaFetchError(
      `Instagram post "${shortcode}" is outside the authorized account media feed or inaccessible.`,
      { code: "MEDIA_NOT_ACCESSIBLE", retryable: false }
    );
  }

  async getFacebookPageFeedIndex(
    targetPageId,
    effectiveToken,
    postFields,
    stats = null
  ) {
    const cacheKey = `${hashTokenKey(effectiveToken)}:${targetPageId}`;
    const cached = this.fbFeedIndexCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      if (stats) stats.mediaCacheHits += 1;
      return cached;
    }

    if (this.pendingFbFeedFetches.has(cacheKey)) {
      return this.pendingFbFeedFetches.get(cacheKey);
    }

    const fetchPromise = (async () => {
      try {
        const items = [];
        let afterCursor = null;

        for (let pageIdx = 0; pageIdx < 3; pageIdx += 1) {
          if (stats) stats.graphCalls += 1;
          const response = await this.http.get(`/${targetPageId}/feed`, {
            params: {
              fields: postFields,
              limit: 100,
              ...(afterCursor ? { after: afterCursor } : {}),
              access_token: effectiveToken,
            },
          });
          await this.checkRateLimitHeaders(response.headers);

          const pageItems = response.data?.data || [];
          items.push(...pageItems);

          afterCursor = response.data?.paging?.cursors?.after || null;
          if (!afterCursor || !response.data?.paging?.next) break;
        }

        const indexObj = {
          items,
          expiresAt: Date.now() + this.mediaCacheTtlMs,
        };
        setBoundedCache(this.fbFeedIndexCache, cacheKey, indexObj, 10);
        return indexObj;
      } catch (err) {
        throw classifyAxiosOrMetaError(err);
      } finally {
        this.pendingFbFeedFetches.delete(cacheKey);
      }
    })();

    this.pendingFbFeedFetches.set(cacheKey, fetchPromise);
    return fetchPromise;
  }

  async fetchFacebookGraphMetrics({
    normalizedUrl,
    inferredCategory,
    pageName,
    pagePostId,
    token,
    stats = null,
  }) {
    const { pageHandle, ownerPageId, postId, fbid, isPhotoUrl } =
      extractFacebookTarget(normalizedUrl);
    let targetPageId = ownerPageId || env.meta.pageId || "";
    let matchedPageName = "";
    let effectiveToken = token;

    // Map User Access Token to matching Page Access Token when /me/accounts is available
    try {
      const managedPages = await this.getManagedFacebookPages(token, stats);
      if (managedPages.length > 0) {
        const matchedPage = pageHandle
          ? managedPages.find(
              (p) =>
                p.username?.toLowerCase() === pageHandle.toLowerCase() ||
                p.id === pageHandle ||
                p.name?.toLowerCase().replace(/\s+/g, "") ===
                  pageHandle.toLowerCase()
            )
          : managedPages.find((p) => p.id === targetPageId) || managedPages[0];

        if (matchedPage) {
          targetPageId = matchedPage.id;
          matchedPageName = matchedPage.name || "";
          effectiveToken = matchedPage.access_token || token;
        }
      }
    } catch (err) {
      const classified = classifyAxiosOrMetaError(err);
      if (classified.retryable || isNonRetryableTokenAuthError(classified)) {
        throw classified;
      }
      // Code 100 on /me/accounts can occur when token is already a Page token; continue only if targetPageId exists
      if (!targetPageId) throw classified;
    }

    if (!targetPageId && !(isPhotoUrl && fbid)) {
      throw new MetaFetchError(
        "META_PAGE_ID is not configured and no managed Facebook Page matched the token.",
        { code: "FB_PAGE_ID_MISSING", retryable: false }
      );
    }

    const postFields =
      "id,message,story,created_time,permalink_url,full_picture,attachments{type,media_type,media{image{src}},subattachments.limit(1){media{image{src}}}},from{id,name},shares,likes.summary(total_count),reactions.summary(total_count),comments.summary(total_count)";
    let found = null;

    // 1a. Photo node direct lookup for /photo/?fbid=... or /photo.php?fbid=...
    if (isPhotoUrl && fbid && /^\d+$/.test(fbid)) {
      try {
        if (stats) stats.graphCalls += 1;
        const photoRes = await this.http.get(`/${fbid}`, {
          params: {
            fields:
              "id,name,caption,images,picture,link,from{id,name},created_time,likes.summary(total_count),reactions.summary(total_count),comments.summary(total_count)",
            access_token: effectiveToken,
          },
        });
        await this.checkRateLimitHeaders(photoRes.headers);
        if (photoRes.data?.id) found = photoRes.data;
      } catch (photoErr) {
        const classified = classifyAxiosOrMetaError(photoErr);
        if (classified.retryable || isNonRetryableTokenAuthError(classified)) {
          throw classified;
        }
      }
    }

    // 1b. Direct Post lookup when numeric postId and targetPageId exist
    if (!found && targetPageId && postId && /^\d+$/.test(postId)) {
      try {
        if (stats) stats.graphCalls += 1;
        const directRes = await this.http.get(`/${targetPageId}_${postId}`, {
          params: {
            fields: postFields,
            access_token: effectiveToken,
          },
        });
        await this.checkRateLimitHeaders(directRes.headers);
        if (directRes.data?.id) found = directRes.data;
      } catch (directErr) {
        const classified = classifyAxiosOrMetaError(directErr);
        if (classified.retryable || isNonRetryableTokenAuthError(classified)) {
          throw classified;
        }
      }
    }

    // 2. Fallback to cached Page feed lookup
    if (!found && targetPageId) {
      const lookupId = postId || pagePostId;
      const feedIndex = await this.getFacebookPageFeedIndex(
        targetPageId,
        effectiveToken,
        postFields,
        stats
      );
      found = feedIndex.items.find((item) => {
        if (lookupId && String(item.id).includes(lookupId)) return true;
        if (
          item.permalink_url &&
          sameFacebookPermalink(item.permalink_url, normalizedUrl)
        ) {
          return true;
        }
        return false;
      });
    }

    if (!found) {
      throw new MetaFetchError(
        "Facebook post not found on the configured authorized Page feed.",
        { code: "FB_POST_NOT_ACCESSIBLE", retryable: false }
      );
    }

    const likes =
      typeof found.reactions?.summary?.total_count === "number"
        ? found.reactions.summary.total_count
        : typeof found.likes?.summary?.total_count === "number"
          ? found.likes.summary.total_count
          : null;
    const comments =
      typeof found.comments?.summary?.total_count === "number"
        ? found.comments.summary.total_count
        : null;
    const shares =
      typeof found.shares?.count === "number" ? found.shares.count : null;

    const attachment = found.attachments?.data?.[0];
    const attachmentIsVideo =
      attachment?.media_type === "video" ||
      /video/i.test(attachment?.type || "");
    const isReel = inferredCategory === "Reel" || attachmentIsVideo;
    const category = isReel ? "Reel" : "Static Post";

    const thumbnail =
      found.full_picture ||
      found.picture ||
      found.images?.[0]?.source ||
      attachment?.media?.image?.src ||
      attachment?.subattachments?.data?.[0]?.media?.image?.src ||
      "";
    const caption = found.message || found.story || found.name || found.caption || "";
    let views = null;
    let viewsReason = isReel
      ? "Video view insights require dedicated Facebook Video Insights permissions."
      : "Views are not provided by the platform for static Facebook posts.";
    let viewsStatus = isReel ? "unavailable" : "not_applicable";

    // Query official Facebook Video Insights only for Reels/videos; never substitute reach/impressions/likes.
    if (isReel) {
      const videoTargetId =
        attachment?.target?.id ||
        (postId && /^\d+$/.test(postId) ? postId : "") ||
        found.id;
      if (videoTargetId) {
        try {
          if (stats) stats.graphCalls += 1;
          const videoInsightsRes = await this.http.get(
            `/${videoTargetId}/video_insights`,
            {
              params: {
                metric: "total_video_views",
                access_token: effectiveToken,
              },
            }
          );
          await this.checkRateLimitHeaders(videoInsightsRes.headers);
          const videoMetric = videoInsightsRes.data?.data?.find(
            (m) =>
              m.name === "total_video_views" ||
              m.name === "post_video_views" ||
              m.name === "views"
          );
          const rawVideoViews =
            videoMetric?.values?.[0]?.value ?? videoMetric?.value;
          if (typeof rawVideoViews === "number" && Number.isFinite(rawVideoViews)) {
            views = Math.trunc(rawVideoViews);
            viewsStatus = "verified";
            viewsReason = "";
          }
        } catch (videoErr) {
          const classified = classifyAxiosOrMetaError(videoErr);
          if (classified.retryable || isNonRetryableTokenAuthError(classified)) {
            throw classified;
          }
          viewsReason = classified.message || viewsReason;
        }
      }
    }

    const now = new Date();

    return {
      deliverable:
        caption.split("\n")[0].slice(0, 120) || `Facebook ${category}`,
      caption,
      thumbnail,
      category,
      pagePostId: found.id || postId || pagePostId,
      page: found.from?.name || matchedPageName || pageName || "Facebook Page",
      views,
      likes,
      shares,
      comments,
      metricStatus:
        likes !== null && comments !== null && (!isReel || views !== null)
          ? "verified"
          : views !== null || likes !== null || comments !== null || shares !== null
            ? "partial"
            : "unavailable",
      metricDetails: {
        views: {
          status: viewsStatus,
          reason: viewsReason,
        },
        likes: {
          status: likes !== null ? "verified" : "unavailable",
          reason: likes !== null ? "" : "Reactions summary unavailable.",
        },
        shares: {
          status: shares !== null ? "verified" : "unavailable",
          reason: shares !== null ? "" : "Share count unavailable on this post.",
        },
        comments: {
          status: comments !== null ? "verified" : "unavailable",
          reason: comments !== null ? "" : "Comments summary unavailable.",
        },
      },
      dataSource: "Meta Graph API",
      fetchedAt: now,
      lastUpdatedAt: now,
    };
  }

  /**
   * Workforce-compatible Facebook public SSR extraction via Axios.
   * Extracts exact integer likes/reactions, comments, shares, and Reel/Video views
   * without fabricating values when metrics are unavailable.
   */
  async fetchFacebookPublic({
    postUrl,
    inferredCategory,
    pageName: fallbackPageName,
    pagePostId: fallbackPostId,
    graphError = null,
  }) {
    const isReel =
      inferredCategory === "Reel" ||
      /\/reel|\/videos|\/watch/i.test(postUrl);
    const category = isReel ? "Reel" : "Static Post";
    const { videoId, postId } = extractFacebookTarget(postUrl);
    const fetchUrl = toPublicFacebookFetchUrl(postUrl);

    let likes = null;
    let comments = null;
    let shares = null;
    let views = null;
    let caption = "";
    let thumbnail = "";
    let pageName = fallbackPageName || "Facebook Page";

    try {
      const res = await this.publicHttp.get(fetchUrl, {
        headers: {
          "User-Agent":
            "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });

      const html = String(res.data || "");
      const finalUrl = res.request?.res?.responseUrl || fetchUrl;
      const ogUrl = extractMetaTagContent(html, ["og:url"]);
      const ogTitleRaw = extractMetaTagContent(html, ["og:title"]);
      const ogDescRaw = extractMetaTagContent(html, ["og:description", "description"]);
      const titleTagRaw = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || "";

      const cleanOgTitle = cleanHtmlText(ogTitleRaw);
      const cleanTitleTag = cleanHtmlText(titleTagRaw);
      const lowerOgTitle = cleanOgTitle.toLowerCase();
      const lowerTitleTag = cleanTitleTag.toLowerCase();

      // Re-resolve target IDs after redirects (/share/r/... -> /reel/<id>/)
      const resolvedTarget = extractFacebookTarget(ogUrl || finalUrl || postUrl);
      const targetVideoId = resolvedTarget.videoId || videoId;
      const targetPostId = resolvedTarget.postId || postId;

      const explicitUnavailable =
        /this content isn't available right now|page isn't available|video isn't available|content not found/i.test(
          html
        );
      if (explicitUnavailable) {
        throw new MetaFetchError(
          "Facebook post is private, deleted, or metrics are unavailable publicly.",
          { code: "FB_POST_UNAVAILABLE", retryable: false }
        );
      }

      const targetVideoNodeRegex = targetVideoId
        ? new RegExp(
            `"(?:id|video_id)"\\s*:\\s*"${escapeRegExp(targetVideoId)}"`,
            "gi"
          )
        : null;
      const targetVideoNodeMatches = targetVideoNodeRegex
        ? [...html.matchAll(targetVideoNodeRegex)]
        : [];
      const hasVideoNodeInHtml = targetVideoNodeMatches.length > 0;
      const hasPostNodeInHtml = targetPostId
        ? new RegExp(
            `"(?:subscription_target_id|id)"\\s*:\\s*"${escapeRegExp(targetPostId)}"`,
            "i"
          ).test(html)
        : false;

      // Reject generic Watch / "Popular videos" feed pages returned for unavailable videos or /watch root
      const redirectedToWatchRoot =
        !targetVideoId &&
        /\/watch\/?$/i.test(
          (() => {
            try {
              return new URL(ogUrl || finalUrl).pathname;
            } catch {
              return "";
            }
          })()
        );
      const hasExplicitWatchShellHeading =
        lowerTitleTag === "video" ||
        lowerTitleTag === "watch" ||
        lowerTitleTag === "popular videos" ||
        lowerOgTitle === "popular videos" ||
        lowerOgTitle === "watch" ||
        lowerOgTitle === "video";
      const isGenericWatchShell =
        redirectedToWatchRoot ||
        (hasExplicitWatchShellHeading &&
          (!ogUrl || /\/watch\/?$/i.test(ogUrl)) &&
          !hasVideoNodeInHtml &&
          !hasPostNodeInHtml);

      if (isGenericWatchShell) {
        throw new MetaFetchError(
          "Facebook post redirected to generic Watch feed; post-specific metrics unavailable.",
          { code: "FB_POST_UNAVAILABLE", retryable: false }
        );
      }

      let targetFeedbackId = "";
      let targetVideoSlice = "";
      // Facebook SSR embeds multiple nodes for the same videoId (player config, feed unit, stats summary).
      // Prefer the slice containing total play_count; fall back to video_view_count only if play_count is absent.
      for (const nodeMatch of targetVideoNodeMatches) {
        if (nodeMatch.index === undefined) continue;
        const candidateSlice = html.slice(
          nodeMatch.index,
          Math.min(html.length, nodeMatch.index + 950)
        );
        const hasPlayCount = /"play_count"\s*:\s*\d+/i.test(candidateSlice);
        const hasViewCount =
          /"video_post_view_count"\s*:\s*\d+/i.test(candidateSlice) ||
          /"video_view_count"\s*:\s*\d+/i.test(candidateSlice);
        if (hasPlayCount) {
          targetVideoSlice = candidateSlice;
          const fbIdM = candidateSlice.match(
            /"is_play_count_supported"\s*:\s*(?:true|false)\s*,\s*"id"\s*:\s*"([^"]+)"/i
          );
          if (fbIdM?.[1]) targetFeedbackId = fbIdM[1];
          break;
        }
        if (!targetVideoSlice && hasViewCount) {
          targetVideoSlice = candidateSlice;
        }
      }

      // 1. Video Views (Reels & Videos only; strictly scoped to target video node or exact og:title)
      if (isReel) {
        if (targetVideoSlice) {
          const scopedViewMatch =
            targetVideoSlice.match(/"play_count"\s*:\s*(\d+)/i) ||
            targetVideoSlice.match(/"video_post_view_count"\s*:\s*(\d+)/i) ||
            targetVideoSlice.match(/"video_view_count"\s*:\s*(\d+)/i);
          if (scopedViewMatch) {
            const val = Number.parseInt(scopedViewMatch[1], 10);
            if (!Number.isNaN(val) && val >= 0) views = val;
          }
        }

        // Only use non-node-anchored UFI2/play_count if HTML didn't contain a video node (e.g. minimal SSR/tests)
        if (views === null && !targetVideoId) {
          const ufiPlayMatch =
            html.match(
              /UFI2ViewCountRenderer[\s\S]{0,350}?"play_count":\s*(\d+)/i
            ) ||
            html.match(
              /"play_count":\s*(\d+)[\s\S]{0,350}?UFI2ViewCountRenderer/i
            );
          if (ufiPlayMatch) {
            const val = Number.parseInt(ufiPlayMatch[1], 10);
            if (!Number.isNaN(val) && val >= 0) views = val;
          }
        }

        if (views === null && cleanOgTitle) {
          const exactMatch = cleanOgTitle.match(/^([0-9,]+)\s+views\b/i);
          if (exactMatch) {
            const val = Number.parseInt(exactMatch[1].replace(/,/g, ""), 10);
            if (!Number.isNaN(val) && val >= 0) views = val;
          }
        }

        if (views === null && !hasVideoNodeInHtml && !targetVideoId) {
          const viewMatch =
            html.match(/"video_view_count":\s*(\d+)/i) ||
            html.match(/"video_post_view_count":\s*(\d+)/i);
          if (viewMatch) {
            const val = Number.parseInt(viewMatch[1], 10);
            if (!Number.isNaN(val) && val >= 0) views = val;
          }
        }
      }

      // Build scoped feedback text for the target post when Relay feedback anchors exist
      const feedbackScopes = [];
      if (targetFeedbackId) {
        const idxFb = html.indexOf(
          `"feedback":{"id":"${targetFeedbackId}"`
        );
        if (idxFb !== -1) {
          feedbackScopes.push(html.slice(idxFb, Math.min(html.length, idxFb + 2500)));
        }
      }
      if (targetPostId) {
        const subRe = new RegExp(
          `"subscription_target_id"\\s*:\\s*"${escapeRegExp(targetPostId)}"`,
          "i"
        );
        const subM = html.match(subRe);
        if (subM && subM.index !== undefined) {
          feedbackScopes.push(
            html.slice(
              Math.max(0, subM.index - 200),
              Math.min(html.length, subM.index + 2200)
            )
          );
        }
      }

      const extractMainReactions = (src) =>
        src.match(
          /"reaction_count"\s*:\s*\{\s*"count"\s*:\s*(\d+)\s*,\s*"is_empty"\s*:\s*(?:true|false)/i
        );
      const extractGenericReactions = (src) =>
        src.match(/"reaction_count"\s*:\s*\{\s*"count"\s*:\s*(\d+)/i) ||
        src.match(/"reaction_count"\s*:\s*(\d+)/i) ||
        src.match(/"likers"\s*:\s*\{\s*"count"\s*:\s*(\d+)/i) ||
        src.match(/"like_count"\s*:\s*(\d+)/i) ||
        src.match(/"i18n_reaction_count"\s*:\s*"(\d+)"/i);

      const extractMainComments = (src) =>
        src.match(/"total_comment_count"\s*:\s*(\d+)/i) ||
        src.match(
          /"comment_rendering_instance"\s*:\s*\{\s*"comments"\s*:\s*\{\s*"total_count"\s*:\s*(\d+)/i
        );
      const extractGenericComments = (src) =>
        src.match(/"total_comment_count"\s*:\s*(\d+)/i) ||
        src.match(/"comments"\s*:\s*\{\s*"total_count"\s*:\s*(\d+)/i) ||
        src.match(/"comment_count"\s*:\s*\{\s*"total_count"\s*:\s*(\d+)/i) ||
        src.match(/"comment_count"\s*:\s*(\d+)/i);

      const extractMainShares = (src) =>
        src.match(
          /"share_count"\s*:\s*\{\s*"count"\s*:\s*(\d+)\s*,\s*"is_empty"\s*:\s*(?:true|false)/i
        ) || src.match(/"i18n_share_count"\s*:\s*"(\d+)"/i);
      const extractGenericShares = (src) =>
        src.match(/"share_count"\s*:\s*\{\s*"count"\s*:\s*(\d+)/i) ||
        src.match(/"shares"\s*:\s*\{\s*"count"\s*:\s*(\d+)/i) ||
        src.match(/"i18n_share_count"\s*:\s*"(\d+)"/i) ||
        src.match(/"share_count"\s*:\s*(\d+)/i);

      const isMultiFeedRelayPage = /"comment_count_reduced"\s*:\s*"/i.test(html);

      // 2. Likes / Reactions (target-scoped / main feedback first — never Related videos pill counts)
      for (const scope of feedbackScopes) {
        const m = extractMainReactions(scope) || extractGenericReactions(scope);
        if (m) {
          likes = Number.parseInt(m[1], 10);
          break;
        }
      }
      if (likes === null) {
        const mainReact = extractMainReactions(html);
        const fallbackReact = !isMultiFeedRelayPage
          ? extractGenericReactions(html)
          : null;
        const m = mainReact || fallbackReact;
        if (m) {
          likes = Number.parseInt(m[1], 10);
        } else if (ogDescRaw) {
          const rawDesc = cleanHtmlText(ogDescRaw);
          const descHeader = rawDesc.split(/\s+-\s+/)[0];
          const exactLikeMatch = descHeader.match(
            /\b(\d[\d,]*)\s*(?:likes?|reactions?)\b/i
          );
          if (exactLikeMatch) {
            likes = parseExactInteger(exactLikeMatch[1]);
          }
        }
      }

      // 3. Comments (target-scoped / main feedback first)
      for (const scope of feedbackScopes) {
        const m = extractMainComments(scope) || extractGenericComments(scope);
        if (m) {
          comments = Number.parseInt(m[1], 10);
          break;
        }
      }
      if (comments === null) {
        const mainComm = extractMainComments(html);
        const fallbackComm = !isMultiFeedRelayPage
          ? extractGenericComments(html)
          : null;
        const m = mainComm || fallbackComm;
        if (m) {
          comments = Number.parseInt(m[1], 10);
        } else if (ogDescRaw) {
          const rawDesc = cleanHtmlText(ogDescRaw);
          const descHeader = rawDesc.split(/\s+-\s+/)[0];
          const exactCommMatch = descHeader.match(/\b(\d[\d,]*)\s*comments?\b/i);
          if (exactCommMatch) {
            comments = parseExactInteger(exactCommMatch[1]);
          }
        }
      }

      // 4. Shares (target-scoped / main feedback first; null when omitted on Reels)
      for (const scope of feedbackScopes) {
        const m = extractMainShares(scope) || extractGenericShares(scope);
        if (m) {
          shares = Number.parseInt(m[1], 10);
          break;
        }
      }
      if (shares === null) {
        const mainShare = extractMainShares(html);
        const fallbackShare = !isMultiFeedRelayPage
          ? extractGenericShares(html)
          : null;
        const m = mainShare || fallbackShare;
        if (m) {
          shares = Number.parseInt(m[1], 10);
        } else if (ogDescRaw) {
          const rawDesc = cleanHtmlText(ogDescRaw);
          const descHeader = rawDesc.split(/\s+-\s+/)[0];
          const exactShareMatch = descHeader.match(/\b(\d[\d,]*)\s*shares?\b/i);
          if (exactShareMatch) {
            shares = parseExactInteger(exactShareMatch[1]);
          }
        }
      }

      // 5. Author / Page Name
      const ownerMatch =
        html.match(/"owner":\s*\{[^}]*"name":\s*"((?:[^"\\]|\\.)+)"/i) ||
        html.match(/"actors":\s*\[\s*\{\s*"name":\s*"((?:[^"\\]|\\.)+)"/i) ||
        html.match(/"author":\s*\{[^}]*"name":\s*"((?:[^"\\]|\\.)+)"/i);
      if (ownerMatch) {
        const candidateOwner = decodeJsonStringLiteral(ownerMatch[1]);
        if (!isPlaceholderFacebookHeading(candidateOwner)) {
          pageName = candidateOwner;
        }
      } else if (cleanOgTitle) {
        const parts = cleanOgTitle.split(/\s*\|\s*|\s*•\s*|\s*-\s*/);
        const candidate =
          parts.length > 1 ? parts[parts.length - 1].trim() : cleanOgTitle.trim();
        if (!isPlaceholderFacebookHeading(candidate)) {
          pageName = candidate;
        }
      }

      // 6. Caption (unescape quotes, newlines, and unicode surrogate pairs; ignore Watch headings)
      const msgMatch = html.match(
        /"message":\s*\{\s*"text":\s*"((?:[^"\\]|\\.)*)"/i
      );
      if (msgMatch && msgMatch[1]) {
        const candidateMsg = decodeJsonStringLiteral(msgMatch[1]);
        if (!isPlaceholderFacebookHeading(candidateMsg)) {
          caption = candidateMsg;
        }
      }
      if (!caption && ogDescRaw) {
        const candidateDesc = cleanHtmlText(ogDescRaw);
        if (!isPlaceholderFacebookHeading(candidateDesc)) {
          caption = candidateDesc;
        }
      }
      if (!caption && cleanOgTitle) {
        const titleParts = cleanOgTitle.split(/\s*\|\s*/);
        const titleBody =
          titleParts.length > 1 && /\bviews\b|\breactions\b/i.test(titleParts[0])
            ? titleParts.slice(1).join(" | ").trim()
            : cleanOgTitle;
        if (!isPlaceholderFacebookHeading(titleBody)) {
          caption = titleBody;
        }
      }

      // 7. Thumbnail
      const imgMatch =
        html.match(/"photo_image":\s*\{\s*"uri":\s*"((?:[^"\\]|\\.)+)"/i) ||
        html.match(/"image":\s*\{\s*"uri":\s*"((?:[^"\\]|\\.)+)"/i);
      if (imgMatch) {
        thumbnail = decodeJsonStringLiteral(imgMatch[1]);
      } else {
        const ogImg = html.match(
          /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i
        );
        if (ogImg) {
          thumbnail = cleanHtmlText(ogImg[1]);
        }
      }
    } catch (err) {
      if (err instanceof MetaFetchError) throw err;
      const classified = classifyAxiosOrMetaError(err);
      if (classified.retryable) throw classified;
      if (graphError && graphError.code !== "META_PAGE_ROLE_OR_2FA_REQUIRED") {
        throw graphError;
      }
      throw new MetaFetchError(
        `Unable to retrieve public Facebook post: ${err.message}`,
        { code: "FB_PUBLIC_FETCH_FAILED", retryable: false }
      );
    }

    const hasMetrics =
      likes !== null ||
      comments !== null ||
      shares !== null ||
      (isReel && views !== null);

    if (!hasMetrics) {
      if (
        graphError &&
        !["META_PAGE_ROLE_OR_2FA_REQUIRED", "FB_POST_NOT_ACCESSIBLE"].includes(
          graphError.code
        )
      ) {
        throw graphError;
      }
      throw new MetaFetchError(
        "Facebook post is private, deleted, or metrics are unavailable publicly.",
        { code: "FB_POST_UNAVAILABLE", retryable: false }
      );
    }

    const now = new Date();
    const deliverable =
      caption.split("\n")[0].slice(0, 120) ||
      `Facebook ${category} (${postId || fallbackPostId || "Post"})`;

    return {
      deliverable,
      caption,
      thumbnail,
      category,
      pagePostId: postId || fallbackPostId || "",
      page: pageName,
      views: isReel ? views : null,
      likes,
      shares,
      comments,
      metricStatus:
        likes !== null &&
        comments !== null &&
        (!isReel || views !== null)
          ? "verified"
          : "partial",
      metricDetails: {
        views: {
          status: isReel
            ? views !== null
              ? "verified"
              : "unavailable"
            : "not_applicable",
          reason: isReel
            ? views !== null
              ? ""
              : "Video view count unavailable on this post."
            : "Views are not provided by the platform for static Facebook posts.",
        },
        likes: {
          status: likes !== null ? "verified" : "unavailable",
          reason: likes !== null ? "" : "Like/reaction count unavailable.",
        },
        shares: {
          status: shares !== null ? "verified" : "unavailable",
          reason: shares !== null ? "" : "Share count unavailable.",
        },
        comments: {
          status: comments !== null ? "verified" : "unavailable",
          reason: comments !== null ? "" : "Comment count unavailable.",
        },
      },
      dataSource: "Facebook Public Live Data",
      fetchedAt: now,
      lastUpdatedAt: now,
    };
  }

  /**
   * Resolves an Instagram /share/{code} (or /share/reel/{code}, /share/p/{code}) URL
   * to its canonical Instagram post/reel URL and real shortcode via:
   * 1. HTTP redirect & OpenGraph/canonical HTML resolution (`facebookexternalhit/1.1` UA)
   * 2. Existing Apify Actor fallback with primary->secondary token rotation
   *
   * Never assumes the share code equals the real shortcode and never classifies
   * network errors, HTTP 429 rate limits, or login restrictions as INVALID_INSTAGRAM_URL.
   */
  async resolveInstagramShareUrl(shareUrl, options = {}) {
    const cached = this.shareUrlCache.get(shareUrl);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }

    const tryNormalizeCanonical = (candidateUrl = "") => {
      if (!candidateUrl || typeof candidateUrl !== "string") return null;
      const trimmed = candidateUrl.trim();
      if (!trimmed || isInstagramShareUrl(trimmed)) return null;
      const shortcode = extractInstagramShortcode(trimmed);
      if (!shortcode) return null;
      const norm = normalizeSocialUrl(trimmed);
      const canonicalUrl = norm.isValid
        ? norm.normalizedUrl
        : `https://instagram.com/${/\/reel/i.test(trimmed) ? "reel" : "p"}/${shortcode}/`;
      const inferredCategory =
        /\/reel/i.test(canonicalUrl) || /\/tv\//i.test(canonicalUrl)
          ? "Reel"
          : "Static Post";
      return { canonicalUrl, shortcode, inferredCategory };
    };

    let rateLimited = false;
    let loginRestricted = false;
    let notFoundConfirmed = false;
    let temporaryFailure = false;
    let failureDetail = "";

    // Step 1: Direct HTTP redirect & canonical meta resolution
    try {
      const res = await this.publicHttp.get(shareUrl, {
        maxRedirects: 6,
        timeout: 10000,
        validateStatus: (status) => status >= 200 && status < 400,
        headers: {
          "User-Agent":
            "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });

      const finalUrl = res?.request?.res?.responseUrl || res?.config?.url || "";
      const locationHeader = res?.headers?.location || "";
      const html = String(res?.data || "");
      const ogUrl = extractMetaTagContent(html, ["og:url"]);
      const canonicalTag =
        html.match(
          /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i
        )?.[1] ||
        html.match(
          /<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i
        )?.[1] ||
        "";
      const jsonCanonicalMatch = html.match(
        /(?:\\*"|")(?:canonical_url|permalink)(?:\\*"|")\s*:\s*(?:\\*"|")(https?:[^"\\]+)(?:\\*"|")/i
      )?.[1];

      const candidates = [
        finalUrl,
        locationHeader,
        ogUrl,
        canonicalTag,
        jsonCanonicalMatch ? decodeJsonStringLiteral(jsonCanonicalMatch) : "",
      ].filter(Boolean);

      for (const candidate of candidates) {
        const resolved = tryNormalizeCanonical(candidate);
        if (resolved) {
          const out = {
            resolved: true,
            ...resolved,
            source: "redirect_resolution",
          };
          setBoundedCache(
            this.shareUrlCache,
            shareUrl,
            { value: out, expiresAt: Date.now() + this.mediaCacheTtlMs },
            200
          );
          return out;
        }
      }

      const lowerHtml = html.toLowerCase();
      if (
        /\/accounts\/login/i.test(finalUrl) ||
        /\/accounts\/login/i.test(locationHeader) ||
        lowerHtml.includes("login_required") ||
        lowerHtml.includes('action="/accounts/login/"')
      ) {
        loginRestricted = true;
        failureDetail = "Instagram share link redirected to a login wall.";
      } else if (
        /sorry,\s*this page isn't available|the link you followed may be broken/i.test(
          lowerHtml
        )
      ) {
        notFoundConfirmed = true;
        failureDetail = "Instagram confirmed shared post is no longer available.";
      } else {
        temporaryFailure = true;
        failureDetail =
          "Instagram share link did not expose a canonical post/reel URL directly.";
      }
    } catch (err) {
      const status = err?.response?.status;
      if (status === 429) {
        rateLimited = true;
        failureDetail = "Instagram rate-limited share URL redirect resolution (HTTP 429).";
      } else if (status === 404) {
        notFoundConfirmed = true;
        failureDetail = "Instagram returned HTTP 404 for share URL.";
      } else if (status === 401 || status === 403) {
        loginRestricted = true;
        failureDetail = `Instagram restricted share URL resolution (HTTP ${status}).`;
      } else {
        const classified = classifyAxiosOrMetaError(err);
        if (classified.code === "RATE_LIMITED") {
          rateLimited = true;
        } else {
          temporaryFailure = true;
        }
        failureDetail = classified.message || err?.message || "Network error during share resolution.";
      }
    }

    // Step 2: Check existing Apify Actor fallback with configured primary->secondary token rotation
    if (options.allowApifyFallback !== false) {
      try {
        const batchRun = await this.apifyManager.runActorBatch({
          actorId:
            env.apify?.actorId ||
            "patient_discovery~instagram-reel-analytics-by-url",
          input: { urls: [shareUrl] },
          pollIntervalMs: options.pollIntervalMs ?? 2500,
          timeoutMs: options.timeoutMs ?? 120000,
        });

        const record =
          Array.isArray(batchRun?.items) && batchRun.items.length > 0
            ? batchRun.items[0]
            : null;
        if (record) {
          const recordUrl = String(record.url || record.permalink || "").trim();
          const recordShortcode = String(
            record.code ||
              record.shortCode ||
              extractInstagramShortcode(recordUrl) ||
              ""
          ).trim();
          const metricsObj = record.metrics || {};
          const rawPlay =
            typeof metricsObj.ig_play_count === "number"
              ? metricsObj.ig_play_count
              : typeof metricsObj.play_count === "number"
                ? metricsObj.play_count
                : typeof record.ig_play_count === "number"
                  ? record.ig_play_count
                  : typeof record.play_count === "number"
                    ? record.play_count
                    : null;

          const inferredReel =
            /\/reel/i.test(recordUrl) ||
            /\/reel/i.test(shareUrl) ||
            String(record.product_type || "").toLowerCase() === "clips" ||
            String(record.media_type || "").toLowerCase() === "video" ||
            (typeof rawPlay === "number" && Number.isFinite(rawPlay));

          const resolvedFromUrl = tryNormalizeCanonical(recordUrl);
          const resolvedShortcode =
            resolvedFromUrl?.shortcode || recordShortcode || "";

          if (resolvedShortcode) {
            const canonicalUrl =
              resolvedFromUrl?.canonicalUrl ||
              `https://instagram.com/${inferredReel ? "reel" : "p"}/${resolvedShortcode}/`;
            const category =
              resolvedFromUrl?.inferredCategory ||
              (inferredReel ? "Reel" : "Static Post");

            const rawLikes =
              typeof metricsObj.like_count === "number"
                ? metricsObj.like_count
                : typeof record.like_count === "number"
                  ? record.like_count
                  : typeof record.likesCount === "number"
                    ? record.likesCount
                    : null;
            const rawComments =
              typeof metricsObj.comment_count === "number"
                ? metricsObj.comment_count
                : typeof record.comment_count === "number"
                  ? record.comment_count
                  : typeof record.commentsCount === "number"
                    ? record.commentsCount
                    : null;
            const likesVal =
              typeof rawLikes === "number" && Number.isFinite(rawLikes)
                ? Math.trunc(rawLikes)
                : null;
            const commentsVal =
              typeof rawComments === "number" && Number.isFinite(rawComments)
                ? Math.trunc(rawComments)
                : null;
            const viewsVal =
              inferredReel && typeof rawPlay === "number" && Number.isFinite(rawPlay)
                ? Math.trunc(rawPlay)
                : null;

            const caption = String(record.caption || "").trim();
            const username = String(
              record.user?.username || record.ownerUsername || ""
            ).trim();
            const page = username ? `@${username}` : "@instagram";
            const thumbnail = sanitizeThumbnailUrl(
              record.display_url || record.thumbnail_url || ""
            );
            const now = new Date();

            const out = {
              resolved: true,
              canonicalUrl,
              shortcode: resolvedShortcode,
              inferredCategory: category,
              source: "apify_share_fallback",
              tokenLabel: batchRun.tokenLabel || "primary",
              apifyMetrics: {
                deliverable:
                  caption.split("\n")[0].slice(0, 120) ||
                  `Instagram ${category} (${resolvedShortcode})`,
                caption,
                thumbnail,
                category,
                pagePostId: resolvedShortcode,
                canonicalUrl,
                page,
                views: viewsVal,
                likes: likesVal,
                shares: null,
                comments: commentsVal,
                metricStatus:
                  likesVal !== null &&
                  commentsVal !== null &&
                  (!inferredReel || viewsVal !== null)
                    ? "verified"
                    : "partial",
                metricDetails: {
                  views: {
                    status: inferredReel
                      ? viewsVal !== null
                        ? "verified"
                        : "unavailable"
                      : "not_applicable",
                    reason: inferredReel
                      ? viewsVal !== null
                        ? ""
                        : "Video view count unavailable via Apify."
                      : "Views are not provided by the platform for static Instagram posts.",
                  },
                  likes: {
                    status: likesVal !== null ? "verified" : "unavailable",
                    reason: likesVal !== null ? "" : "Like count unavailable.",
                  },
                  shares: {
                    status: "unavailable",
                    reason: "Instagram does not expose share counts.",
                  },
                  comments: {
                    status: commentsVal !== null ? "verified" : "unavailable",
                    reason: commentsVal !== null ? "" : "Comment count unavailable.",
                  },
                },
                dataSource: "Apify Share URL Fallback",
                fetchedAt: now,
                lastUpdatedAt: now,
              },
            };
            setBoundedCache(
              this.shareUrlCache,
              shareUrl,
              { value: out, expiresAt: Date.now() + this.mediaCacheTtlMs },
              200
            );
            return out;
          }
        }
      } catch (apifyErr) {
        if (apifyErr?.code !== "APIFY_DISABLED_IN_TEST") {
          const safeApifyMsg = this.apifyManager.sanitize(
            apifyErr?.message || "Apify fallback failed."
          );
          failureDetail = `${failureDetail} (Apify fallback: ${safeApifyMsg})`.trim();
        }
      }
    }

    // Step 3: Classify failure honestly without ever falsely emitting INVALID_INSTAGRAM_URL
    if (rateLimited) {
      throw new MetaFetchError(
        failureDetail || "Instagram rate-limited share URL resolution.",
        { code: "RATE_LIMITED", retryable: true }
      );
    }
    if (loginRestricted) {
      throw new MetaFetchError(
        failureDetail || "Instagram share URL requires authentication/login to resolve.",
        { code: "IG_SHARE_LOGIN_REQUIRED", retryable: true }
      );
    }
    if (notFoundConfirmed && !temporaryFailure) {
      throw new MetaFetchError(
        failureDetail || "Instagram shared post is private or no longer available.",
        { code: "IG_POST_UNAVAILABLE", retryable: false }
      );
    }
    throw new MetaFetchError(
      failureDetail || "Could not temporarily resolve Instagram share URL.",
      { code: "IG_SHARE_RESOLUTION_FAILED", retryable: true }
    );
  }

  /**
   * Workforce-compatible Instagram public embed/OpenGraph fallback via Axios.
   */
  async fetchInstagramPublic({
    postUrl,
    inferredCategory,
    pageName: fallbackPageName,
    pagePostId: fallbackPostId,
    graphError = null,
    skipOptionalMetadata = false,
  }) {
    const shortcode = extractInstagramShortcode(postUrl) || fallbackPostId;
    if (!shortcode) {
      throw new MetaFetchError("Invalid Instagram post URL format.", {
        code: "INVALID_INSTAGRAM_URL",
        retryable: false,
      });
    }

    let isReel = inferredCategory === "Reel" || /\/reel/i.test(postUrl);
    let likes = null;
    let likesHidden = false;
    let comments = null;
    let views = null;
    let embedViews = null;
    let caption = "";
    let thumbnail = "";
    let pageName = fallbackPageName || "@instagram";
    let resolvedUsername =
      cleanInstagramUsername(fallbackPageName) ||
      cleanInstagramUsername(
        postUrl.match(/instagram\.com\/([a-zA-Z0-9._]+)\/(?:reel|reels|p)\//i)?.[1] ||
          ""
      );

    let embedUnavailable = false;
    // Step 1: Public Instagram Embed (/embed/captioned/) for Likes, Comments, username, and comparison-only embed video_view_count
    try {
      const embedUrl = `https://www.instagram.com/${isReel ? "reel" : "p"}/${shortcode}/embed/captioned/`;
      const res = await this.publicHttp.get(embedUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      });
      const html = String(res.data || "");

      // Instagram returns an ebmMessage placeholder on /embed/captioned/ for embed-disabled
      // or restricted posts even when the post itself is live and public on /reel/<shortcode>/.
      embedUnavailable =
        /link to this photo or video may be broken|post may have been removed|sorry, this page isn't available|page not found/i.test(
          html
        );

      if (!embedUnavailable) {
        const extracted = extractInstagramJsonMetrics(html, {
          isReel,
          isCanonicalPage: false,
          shortcode,
        });
        isReel = extracted.isReel;
        if (extracted.likesHidden) likesHidden = true;
        if (extracted.views !== null) embedViews = extracted.views;
        if (extracted.likes !== null) likes = extracted.likes;
        if (extracted.comments !== null) comments = extracted.comments;
        if (extracted.pageName) {
          pageName = extracted.pageName;
          if (!resolvedUsername) {
            resolvedUsername = cleanInstagramUsername(extracted.pageName);
          }
        }
        if (!resolvedUsername) {
          resolvedUsername = extractInstagramUsernameFromHtml(html);
        }
        if (extracted.thumbnail) thumbnail = extracted.thumbnail;
        if (extracted.caption) caption = extracted.caption;
        if (!thumbnail) {
          const embedOgImg = extractMetaTagContent(html, ["og:image"]);
          if (embedOgImg) thumbnail = sanitizeThumbnailUrl(embedOgImg);
        }
      }
    } catch (err) {
      embedUnavailable = true;
      const classified = classifyAxiosOrMetaError(err);
      if (classified.retryable) throw classified;
    }

    // Step 2: Canonical post OpenGraph + SSR extraction whenever any applicable metric,
    // creator username (for Reels Grid lookup), thumbnail, or caption is missing.
    const shouldFetchCanonical = skipOptionalMetadata
      ? embedUnavailable ||
        (isReel && !resolvedUsername) ||
        (isReel && likes === null && comments === null)
      : (!likesHidden && likes === null) ||
        comments === null ||
        (isReel && !resolvedUsername) ||
        !thumbnail ||
        !caption;
    if (shouldFetchCanonical) {
      try {
        const ogUrl = `https://www.instagram.com/${isReel ? "reel" : "p"}/${shortcode}/`;
        const ogRes = await this.publicHttp.get(ogUrl, {
          headers: {
            "User-Agent":
              "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
          },
        });
        const ogHtml = String(ogRes.data || "");

        const extractedOgJson = extractInstagramJsonMetrics(ogHtml, {
          isReel,
          isCanonicalPage: true,
          shortcode,
        });
        const isGenericPageName =
          !pageName || pageName === "@instagram" || pageName === "Instagram Page";
        if (extractedOgJson.isReel) isReel = true;
        if (embedViews === null && extractedOgJson.views !== null) {
          embedViews = extractedOgJson.views;
        }
        if (likes === null && extractedOgJson.likes !== null) {
          likes = extractedOgJson.likes;
        }
        if (comments === null && extractedOgJson.comments !== null) {
          comments = extractedOgJson.comments;
        }
        if (isGenericPageName && extractedOgJson.pageName) {
          pageName = extractedOgJson.pageName;
        }
        if (!resolvedUsername && extractedOgJson.pageName) {
          resolvedUsername = cleanInstagramUsername(extractedOgJson.pageName);
        }
        if (!resolvedUsername) {
          resolvedUsername = extractInstagramUsernameFromHtml(ogHtml);
        }
        if (!thumbnail && extractedOgJson.thumbnail) {
          thumbnail = extractedOgJson.thumbnail;
        }
        if (!caption && extractedOgJson.caption) {
          caption = extractedOgJson.caption;
        }

        const rawOgDesc = extractMetaTagContent(ogHtml, [
          "og:description",
          "description",
        ]);
        if (rawOgDesc) {
          const descContent = cleanHtmlText(rawOgDesc);
          const metaBoundary = /\s+-\s+@?[a-zA-Z0-9_.]+\s+on\s+/i;
          const metaHeader = metaBoundary.test(descContent)
            ? descContent.split(metaBoundary)[0]
            : descContent.split(/:\s*"/)[0];
          const likeM = metaHeader.match(/\b(\d[\d,.KMkm]*)\s*likes?\b/i);
          const commM = metaHeader.match(/\b(\d[\d,.KMkm]*)\s*comments?\b/i);
          const userM = descContent.match(/-\s*@?([a-zA-Z0-9_.]+)\s+on\s+/i);
          const capM = descContent.match(/:\s*"([\s\S]+)"\s*\.?$/);

          if (likes === null && !extractedOgJson.likesHidden && likeM) {
            likes = parseExactInteger(likeM[1]);
          }
          if (comments === null && commM) {
            comments = parseExactInteger(commM[1]);
          }
          if (userM) {
            if (!resolvedUsername) {
              resolvedUsername = cleanInstagramUsername(userM[1]);
            }
            if (
              !pageName ||
              pageName === "@instagram" ||
              pageName === "Instagram Page"
            ) {
              pageName = `@${userM[1]}`;
            }
          }
          if (!caption && capM) caption = capM[1].trim();
        }

        if (!thumbnail) {
          const ogImg = extractMetaTagContent(ogHtml, ["og:image"]);
          if (ogImg) thumbnail = sanitizeThumbnailUrl(ogImg);
        }

        if (
          !pageName ||
          pageName === "@instagram" ||
          pageName === "Instagram Page"
        ) {
          const ogTitle = extractMetaTagContent(ogHtml, ["og:title"]);
          if (ogTitle) {
            const author = cleanHtmlText(ogTitle)
              .split(/\s+on Instagram/i)[0]
              .trim();
            if (author && author.toLowerCase() !== "instagram") {
              pageName = author;
            }
          }
        }
      } catch (ogErr) {
        const classified = classifyAxiosOrMetaError(ogErr);
        if (classified.retryable) throw classified;
      }
    }

    // Step 3: For Instagram Reels ONLY, fetch displayed Views from creator's /{username}/reels/ Grid.
    // Never assign embed video_view_count as Reel Views, and never apply Reel Grid Views to Static Posts.
    let gridResult = null;
    if (isReel) {
      if (!resolvedUsername) {
        resolvedUsername = cleanInstagramUsername(pageName);
      }
      gridResult = await this.instagramGridService.getReelGridViews({
        username: resolvedUsername,
        shortcode,
        postUrl,
      });
      if (gridResult?.matched && typeof gridResult.views === "number") {
        views = gridResult.views;
      } else {
        views = null;
      }
    }

    const hasMetrics =
      likes !== null || comments !== null || (isReel && views !== null);
    if (!hasMetrics) {
      if (
        graphError &&
        !["META_PAGE_ROLE_OR_2FA_REQUIRED", "MEDIA_NOT_ACCESSIBLE"].includes(
          graphError.code
        )
      ) {
        throw graphError;
      }
      throw new MetaFetchError(
        "Instagram post is private, deleted, or public metrics are unavailable.",
        { code: "IG_POST_UNAVAILABLE", retryable: false }
      );
    }

    const category = isReel ? "Reel" : "Static Post";
    const now = new Date();
    const viewsReason = isReel
      ? views !== null
        ? gridResult?.precision === "abbreviated"
          ? gridResult.reason
          : ""
        : gridResult?.reason ||
          "Instagram Reels Grid count unavailable or requires authentication."
      : "Views are not provided by the platform for static Instagram posts.";

    return {
      deliverable:
        caption.split("\n")[0].slice(0, 120) ||
        `Instagram ${category} (${shortcode})`,
      caption,
      thumbnail,
      category,
      pagePostId: shortcode,
      page: pageName,
      views: isReel ? views : null,
      embedViewsComparison: isReel ? embedViews : null,
      gridPrecision: isReel ? gridResult?.precision || null : null,
      gridRawText: isReel ? gridResult?.rawText || null : null,
      gridSourceUrl: isReel ? gridResult?.sourceUrl || "" : "",
      gridErrorCode: isReel ? gridResult?.errorCode || null : null,
      likes,
      shares: null,
      comments,
      metricStatus:
        likes !== null && comments !== null && (!isReel || views !== null)
          ? "verified"
          : "partial",
      metricDetails: {
        views: {
          status: isReel
            ? views !== null
              ? "verified"
              : "unavailable"
            : "not_applicable",
          reason: viewsReason,
          ...(isReel && gridResult?.precision
            ? {
                precision: gridResult.precision,
                rawText: gridResult.rawText,
              }
            : {}),
        },
        likes: {
          status: likes !== null ? "verified" : "unavailable",
          reason: likes !== null ? "" : "Like count hidden or unavailable.",
        },
        shares: {
          status: "unavailable",
          reason: "Instagram does not expose share counts.",
        },
        comments: {
          status: comments !== null ? "verified" : "unavailable",
          reason: comments !== null ? "" : "Comment count unavailable.",
        },
      },
      dataSource:
        isReel && gridResult?.matched
          ? "Instagram Reels Grid Live Data"
          : "Instagram Public Live Data",
      fetchedAt: now,
      lastUpdatedAt: now,
    };
  }

  /**
   * Resolves a genuine live cover image URL from a public Instagram or Facebook
   * post URL without failing when engagement metrics are hidden or unavailable.
   */
  async fetchPublicThumbnailUrl(postUrl = "") {
    if (!postUrl || typeof postUrl !== "string") return "";

    if (/instagram\.com|instagr\.am/i.test(postUrl)) {
      let targetUrl = postUrl;
      if (isInstagramShareUrl(targetUrl)) {
        try {
          const resolved = await this.resolveInstagramShareUrl(targetUrl);
          targetUrl = resolved.canonicalUrl || targetUrl;
        } catch {
          return "";
        }
      }
      const shortcode = extractInstagramShortcode(targetUrl);
      if (!shortcode) return "";
      const isReel = /\/reels?\//i.test(postUrl);

      try {
        const embedUrl = `https://www.instagram.com/${isReel ? "reel" : "p"}/${shortcode}/embed/captioned/`;
        const res = await this.publicHttp.get(embedUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0",
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          },
        });
        const html = String(res.data || "");
        const extracted = extractInstagramJsonMetrics(html, { isReel });
        if (extracted.thumbnail) return extracted.thumbnail;
        const embedOgImg = sanitizeThumbnailUrl(
          extractMetaTagContent(html, ["og:image"])
        );
        if (embedOgImg) return embedOgImg;
      } catch {
        // Continue to canonical OpenGraph fallback
      }

      try {
        const ogUrl = `https://www.instagram.com/${isReel ? "reel" : "p"}/${shortcode}/`;
        const ogRes = await this.publicHttp.get(ogUrl, {
          headers: {
            "User-Agent":
              "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
          },
        });
        const ogHtml = String(ogRes.data || "");
        const extracted = extractInstagramJsonMetrics(ogHtml, { isReel });
        if (extracted.thumbnail) return extracted.thumbnail;
        const ogImg = sanitizeThumbnailUrl(
          extractMetaTagContent(ogHtml, ["og:image"])
        );
        if (ogImg) return ogImg;
      } catch {
        return "";
      }
      return "";
    }

    if (/facebook\.com|fb\.watch/i.test(postUrl)) {
      try {
        const fetchUrl = toPublicFacebookFetchUrl(postUrl);
        const res = await this.publicHttp.get(fetchUrl, {
          headers: {
            "User-Agent":
              "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
          },
        });
        const html = String(res.data || "");
        const imgMatch =
          html.match(/"photo_image":\s*\{\s*"uri":\s*"((?:[^"\\]|\\.)+)"/i) ||
          html.match(/"image":\s*\{\s*"uri":\s*"((?:[^"\\]|\\.)+)"/i);
        if (imgMatch?.[1]) {
          const parsed = sanitizeThumbnailUrl(
            decodeJsonStringLiteral(imgMatch[1])
          );
          if (parsed) return parsed;
        }
        const ogImg = sanitizeThumbnailUrl(
          extractMetaTagContent(html, ["og:image"])
        );
        if (ogImg) return ogImg;
      } catch {
        return "";
      }
    }

    return "";
  }

  getConfiguredApifyTokens() {
    return this.apifyManager.getConfiguredTokens();
  }

  async getApifyAccountQuota(tokenEntry, { forceRefresh = false } = {}) {
    return this.apifyManager.inspectTokenQuota(tokenEntry, { forceRefresh });
  }

  async selectAvailableApifyToken(options = {}) {
    return this.apifyManager.selectAvailableToken(options);
  }

  /**
   * Batched Apify fallback for Instagram Reels ONLY when official Graph & Reels Grid
   * extraction cannot verify Views. Uses the shared ApifyTokenManager for
   * primary->secondary token rotation, 429 backoff, duplicate-job protection,
   * and zero-secret logging, then matches items strictly by shortcode.
   */
  async fetchInstagramReelsViaApify(items = [], options = {}) {
    const normalizedItems = [];
    const seenCodes = new Set();
    for (const rawItem of Array.isArray(items) ? items : []) {
      const shortcode = String(
        rawItem?.shortcode || extractInstagramShortcode(rawItem?.postUrl || "") || ""
      ).trim();
      if (!shortcode || seenCodes.has(shortcode)) continue;
      seenCodes.add(shortcode);
      normalizedItems.push({
        shortcode,
        postUrl:
          rawItem?.postUrl || `https://www.instagram.com/reel/${shortcode}/`,
      });
    }

    const resultsByShortcode = new Map();
    if (normalizedItems.length === 0) {
      return {
        resultsByShortcode,
        errorCode: null,
        reason: "",
        actorId: env.apify?.actorId || "",
      };
    }

    const batchSlice = normalizedItems.slice(
      0,
      Math.max(1, Math.min(25, options.maxBatchSize || env.apify?.maxBatchSize || 15))
    );
    const batchKey = batchSlice
      .map((item) => item.shortcode)
      .sort()
      .join(",");

    if (this.inFlightApifyBatches.has(batchKey)) {
      return this.inFlightApifyBatches.get(batchKey);
    }

    const actorId =
      options.actorId ||
      env.apify?.actorId ||
      "patient_discovery~instagram-reel-analytics-by-url";
    const pollIntervalMs = options.pollIntervalMs ?? 2500;
    const timeoutMs = options.timeoutMs ?? 120000;

    const runPromise = (async () => {
      try {
        const batchRun = await this.apifyManager.runActorBatch({
          actorId,
          input: { urls: batchSlice.map((item) => item.postUrl) },
          pollIntervalMs,
          timeoutMs,
          minRemainingUsd: options.minRemainingUsd,
          rateLimitBackoffMs: options.rateLimitBackoffMs,
        });

        for (const record of batchRun.items) {
          const itemCode = String(
            record?.code ||
              record?.shortCode ||
              extractInstagramShortcode(record?.url || record?.inputUrl || "") ||
              ""
          ).trim();
          if (!itemCode || !seenCodes.has(itemCode)) continue;

          const metricsObj = record?.metrics || {};
          const rawPlay =
            typeof metricsObj.ig_play_count === "number"
              ? metricsObj.ig_play_count
              : typeof metricsObj.play_count === "number"
                ? metricsObj.play_count
                : typeof record?.ig_play_count === "number"
                  ? record.ig_play_count
                  : typeof record?.play_count === "number"
                    ? record.play_count
                    : null;
          if (
            typeof rawPlay === "number" &&
            Number.isFinite(rawPlay) &&
            rawPlay >= 0
          ) {
            resultsByShortcode.set(itemCode, {
              shortcode: itemCode,
              views: Math.trunc(rawPlay),
              rawField:
                typeof metricsObj.ig_play_count === "number"
                  ? "metrics.ig_play_count"
                  : "play_count",
              source: "Apify Instagram Reel Play Count",
              actorId,
              runId: batchRun.runId || "",
              tokenLabel: batchRun.tokenLabel || "primary",
              envName: batchRun.envName,
            });
          }
        }

        return {
          resultsByShortcode,
          errorCode: resultsByShortcode.size > 0 ? null : "APIFY_NO_VIEWS_RETURNED",
          reason:
            resultsByShortcode.size > 0
              ? ""
              : "Apify returned no verified Reel play counts for requested shortcodes.",
          actorId,
          runId: batchRun.runId || "",
          tokenLabel: batchRun.tokenLabel || "primary",
          envName: batchRun.envName,
        };
      } catch (err) {
        return {
          resultsByShortcode,
          errorCode: err?.code || "APIFY_REQUEST_FAILED",
          reason: this.apifyManager.sanitize(
            err?.message || "Apify Actor execution failed."
          ),
          actorId,
          runId: err?.runId || "",
          tokenLabel: err?.tokenLabel || "",
        };
      } finally {
        this.inFlightApifyBatches.delete(batchKey);
      }
    })();

    this.inFlightApifyBatches.set(batchKey, runPromise);
    return runPromise;
  }

  /**
   * Inspects configured Meta Graph API & Apify credential health without exposing
   * any token values or secrets. Optionally exchanges Meta token via fb_exchange_token
   * when META_APP_ID & META_APP_SECRET are valid.
   */
  async inspectCredentials({ attemptRefresh = false } = {}) {
    const token = this.getAccessToken();
    const metaDiag = {
      configured: Boolean(token),
      envVars: ["META_PAGE_ACCESS_TOKEN", "META_APP_ID", "META_APP_SECRET", "META_PAGE_ID", "INSTAGRAM_ACCOUNT_ID"],
      apiVersion: this.apiVersion,
      appConfigured: Boolean(env.meta.appId && env.meta.appSecret),
      pageIdConfigured: Boolean(env.meta.pageId),
      instagramAccountIdConfigured: Boolean(env.meta.instagramAccountId),
      tokenStatus: token ? "unknown" : "unconfigured",
      errorCode: null,
      errorSubcode: null,
      message: token ? "" : "META_PAGE_ACCESS_TOKEN is not configured.",
      scopes: [],
      refreshAttempted: false,
      refreshedInMemory: false,
    };

    if (token) {
      if (attemptRefresh && env.meta.appId && env.meta.appSecret) {
        metaDiag.refreshAttempted = true;
        try {
          const exRes = await this.http.get("/oauth/access_token", {
            params: {
              grant_type: "fb_exchange_token",
              client_id: env.meta.appId,
              client_secret: env.meta.appSecret,
              fb_exchange_token: token,
            },
          });
          if (exRes.data?.access_token) {
            this.inMemoryAccessToken = String(exRes.data.access_token).trim();
            metaDiag.refreshedInMemory = true;
          }
        } catch (exErr) {
          const classified = classifyAxiosOrMetaError(exErr);
          metaDiag.refreshErrorCode = classified.code;
          metaDiag.refreshMessage = classified.message;
        }
      }

      const activeToken = this.getAccessToken();
      try {
        const meRes = await this.http.get("/me", {
          params: { fields: "id,name", access_token: activeToken },
        });
        metaDiag.tokenStatus = "valid";
        metaDiag.actorName = meRes.data?.name || "";
        metaDiag.message = "Meta Graph token authenticated cleanly.";
      } catch (meErr) {
        const classified = classifyAxiosOrMetaError(meErr);
        const rawErr = meErr?.response?.data?.error || {};
        metaDiag.tokenStatus =
          classified.code === "META_PAGE_ROLE_OR_2FA_REQUIRED"
            ? "role_or_2fa_required"
            : classified.code === "META_TOKEN_EXPIRED"
              ? "expired"
              : "error";
        metaDiag.errorCode = rawErr.code || classified.code;
        metaDiag.errorSubcode = rawErr.error_subcode || null;
        metaDiag.message = classified.message;
      }

      if (env.meta.appId && env.meta.appSecret) {
        try {
          const dbgRes = await this.http.get("/debug_token", {
            params: {
              input_token: activeToken,
              access_token: `${env.meta.appId}|${env.meta.appSecret}`,
            },
          });
          const dbg = dbgRes.data?.data || {};
          metaDiag.isValid = Boolean(dbg.is_valid);
          metaDiag.scopes = Array.isArray(dbg.scopes) ? dbg.scopes : [];
          metaDiag.expiresAt = dbg.expires_at
            ? new Date(dbg.expires_at * 1000).toISOString()
            : null;
        } catch (dbgErr) {
          const rawDbg = dbgErr?.response?.data?.error || {};
          metaDiag.debugTokenErrorCode = rawDbg.code || "DEBUG_TOKEN_FAILED";
          metaDiag.debugTokenMessage =
            rawDbg.message || dbgErr?.message || "Could not verify Meta app signature.";
        }
      }
    }

    const apifyDiag = await this.apifyManager.getDiagnostics();

    return {
      meta: metaDiag,
      apify: apifyDiag,
      instagramGrid: {
        browserExecutableDetected: Boolean(
          this.instagramGridService?.resolveBrowserExecutablePath?.()
        ),
      },
      scheduler: {
        intervalMinutes: env.viewsSync?.intervalMinutes ?? 7,
        staleAfterHours: env.viewsSync?.staleAfterHours ?? 24,
        attemptCooldownMinutes: env.viewsSync?.attemptCooldownMinutes ?? 60,
        enableApifyFallback: Boolean(env.viewsSync?.enableApifyFallback),
        cronSecretConfigured: Boolean(env.viewsSync?.cronSecret),
      },
    };
  }

  buildMockResponse({
    normalizedUrl,
    platform,
    inferredCategory,
    pageName,
    pagePostId,
  }) {
    const seed = hashSeed(normalizedUrl);
    const isReel = inferredCategory === "Reel";
    const views = isReel ? 10000 + (seed % 45000) : null;
    const likes = 350 + (seed % 3200);
    const comments = Math.round(likes * 0.045);
    const shares = platform === "Facebook" ? Math.round(likes * 0.14) : null;
    const now = new Date();

    return {
      deliverable: `${platform} ${inferredCategory} (${pagePostId || seed % 9999})`,
      caption: `${platform} ${inferredCategory} deliverable imported from ${pageName || platform}`,
      thumbnail: "",
      category: inferredCategory,
      pagePostId: pagePostId || String(180400000000 + (seed % 99999999)),
      page: pageName || (platform === "Instagram" ? "@mockclient" : "Mock Page"),
      views,
      likes,
      shares,
      comments,
      metricStatus: isReel && platform === "Instagram" ? "partial" : "verified",
      metricDetails: {
        views: {
          status: isReel ? "verified" : "not_applicable",
          reason: isReel ? "" : "Views are not applicable for static posts.",
        },
        likes: { status: "verified", reason: "" },
        shares: {
          status: shares !== null ? "verified" : "unavailable",
          reason:
            shares !== null
              ? ""
              : "Instagram Graph API does not expose share counts.",
        },
        comments: { status: "verified", reason: "" },
      },
      dataSource: "Mock Meta Adapter",
      fetchedAt: now,
      lastUpdatedAt: now,
    };
  }
}

export const metaApiService = new MetaApiService();
