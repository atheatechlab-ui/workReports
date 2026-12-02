import { createHash } from "crypto";
import axios from "axios";
import { env } from "../config/env.js";
import { extractInstagramShortcode } from "../utils/urlNormalizer.js";
import { computeMetaUsageCooldownMs, sleep } from "../utils/rateLimiter.js";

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

function extractInstagramJsonMetrics(html = "", { isReel = false } = {}) {
  let detectedReel =
    isReel ||
    html.includes('"product_type":"clips"') ||
    html.includes("video_duration") ||
    html.includes('"is_video":true');
  let views = null;
  let likes = null;
  let comments = null;
  let pageName = "";
  let thumbnail = "";
  let caption = "";

  if (detectedReel) {
    const viewMatch =
      html.match(/video_view_count[^\d]*(\d+)/i) ||
      html.match(/play_count[^\d]*(\d+)/i);
    if (viewMatch) views = Number.parseInt(viewMatch[1], 10);
  }

  const likesHiddenByCreator =
    /likes? are hidden|like_and_view_counts_disabled["\\]*:\s*true/i.test(html);
  const likeMatch =
    html.match(/edge_liked_by[^\d-]*(-?\d+)/i) ||
    html.match(/like_count[^\d-]*(-?\d+)/i);
  if (likeMatch) {
    const parsedLikes = Number.parseInt(likeMatch[1], 10);
    if (parsedLikes > 0) {
      likes = parsedLikes;
    } else if (parsedLikes === 0 && !likesHiddenByCreator) {
      const textLikeMatch = html.match(/(\d[\d,.KMkm]*)\s*likes?/i);
      likes = textLikeMatch ? parseExactInteger(textLikeMatch[1]) : 0;
    }
  } else {
    const textLikeMatch = html.match(/(\d[\d,.KMkm]*)\s*likes?/i);
    if (textLikeMatch) likes = parseExactInteger(textLikeMatch[1]);
  }

  const commentMatch =
    html.match(/edge_media_to_comment[^\d]*(\d+)/i) ||
    html.match(/comment_count[^\d]*(\d+)/i);
  if (commentMatch) {
    comments = Number.parseInt(commentMatch[1], 10);
  } else {
    const textCommentMatch = html.match(/(\d[\d,.KMkm]*)\s*comments?/i);
    if (textCommentMatch) {
      comments = parseExactInteger(textCommentMatch[1]);
    }
  }

  const ownerMatch = html.match(
    /(?:\\*"|")username(?:\\*"|"):\s*(?:\\*"|")([a-zA-Z0-9_.]+)/i
  );
  if (ownerMatch) pageName = `@${ownerMatch[1]}`;

  const displayUrlMatch =
    html.match(
      /display_url(?:\\*"|")\s*:\s*(?:\\*"|")(https?(?::\\*\/\\*\/)[^"\s<>]+?)(?:\\*"|")/i
    ) ||
    html.match(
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

  const captionJsonMatch = html.match(
    /edge_media_to_caption[\s\S]{0,200}?"text"\s*:\s*"((?:[^"\\]|\\.)*)"/i
  );
  if (captionJsonMatch?.[1]) {
    caption = decodeJsonStringLiteral(captionJsonMatch[1]);
  } else {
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
    this.managedPagesCache = new Map();
    this.pendingManagedPages = new Map();
    this.igAccountIdsCache = new Map();
    this.authFailureCache = new Map();
    this.igMediaIndexCache = new Map();
    this.pendingIgMediaFetches = new Map();
    this.fbFeedIndexCache = new Map();
    this.pendingFbFeedFetches = new Map();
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
    return env.meta.accessToken || "";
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
            return await this.fetchInstagramGraphMetrics({
              normalizedUrl,
              inferredCategory,
              pageName,
              pagePostId,
              token,
              stats,
            });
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
      return this.fetchInstagramPublic({
        postUrl: normalizedUrl,
        inferredCategory,
        pageName,
        pagePostId,
        graphError,
      });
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
          (m) => m.name === "views" || (isReel && m.name === "plays")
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
    const views = null;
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
        likes !== null || comments !== null || shares !== null
          ? !isReel && likes !== null && comments !== null
            ? "verified"
            : "partial"
          : "unavailable",
      metricDetails: {
        views: {
          status: isReel ? "unavailable" : "not_applicable",
          reason: isReel
            ? "Video view insights require dedicated Facebook Video Insights permissions."
            : "Views are not provided by the platform for static Facebook posts.",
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

      // 1. Video Views (Reels & Videos only)
      if (isReel) {
        if (videoId) {
          const targetPlayRegex = new RegExp(
            `(?:"id"\\s*:\\s*"${videoId}"[\\s\\S]{0,500}?"play_count"\\s*:\\s*(\\d+)|"play_count"\\s*:\\s*(\\d+)[\\s\\S]{0,500}?"id"\\s*:\\s*"${videoId}")`,
            "i"
          );
          const targetPlayMatch = html.match(targetPlayRegex);
          if (targetPlayMatch) {
            const val = Number.parseInt(
              targetPlayMatch[1] || targetPlayMatch[2],
              10
            );
            if (!Number.isNaN(val) && val >= 0) views = val;
          }
        }

        if (views === null) {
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

        if (views === null) {
          const playMatch = html.match(/"play_count":\s*(\d+)/i);
          if (playMatch) {
            const val = Number.parseInt(playMatch[1], 10);
            if (!Number.isNaN(val) && val >= 0) views = val;
          }
        }

        if (views === null) {
          const ogTitle = html.match(
            /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i
          );
          if (ogTitle) {
            const exactMatch = ogTitle[1].match(/^([0-9,]+)\s+views/i);
            if (exactMatch && !/[kmKM]/.test(exactMatch[1])) {
              const val = Number.parseInt(
                exactMatch[1].replace(/,/g, ""),
                10
              );
              if (!Number.isNaN(val) && val >= 0) views = val;
            }
          }
        }

        if (views === null) {
          const viewMatch =
            html.match(/"video_view_count":\s*(\d+)/i) ||
            html.match(/"video_post_view_count":\s*(\d+)/i);
          if (viewMatch) {
            const val = Number.parseInt(viewMatch[1], 10);
            if (!Number.isNaN(val) && val >= 0) views = val;
          }
        }
      }

      // 2. Likes / Reactions (exact integer only)
      const reactionMatch =
        html.match(/"reaction_count":\s*\{\s*"count":\s*(\d+)/i) ||
        html.match(/"reaction_count":\s*(\d+)/i) ||
        html.match(/"likers":\s*\{\s*"count":\s*(\d+)/i) ||
        html.match(/"like_count":\s*(\d+)/i) ||
        html.match(/"i18n_reaction_count":\s*"(\d+)"/i);
      if (reactionMatch) {
        likes = Number.parseInt(reactionMatch[1], 10);
      } else {
        const ogDesc = html.match(
          /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i
        );
        if (ogDesc) {
          const rawDesc = cleanHtmlText(ogDesc[1]);
          const exactLikeMatch = rawDesc.match(
            /(\d[\d,]*)\s*(?:likes?|reactions?)/i
          );
          if (exactLikeMatch && !/\d+[.,]\d+[kmKM]/.test(rawDesc)) {
            likes = parseExactInteger(exactLikeMatch[1]);
          }
        }
      }

      // 3. Comments (exact integer only)
      const commentMatch =
        html.match(/"total_comment_count":\s*(\d+)/i) ||
        html.match(/"comments":\s*\{\s*"total_count":\s*(\d+)/i) ||
        html.match(/"comment_count":\s*(\d+)/i);
      if (commentMatch) {
        comments = Number.parseInt(commentMatch[1], 10);
      } else {
        const ogDesc = html.match(
          /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i
        );
        if (ogDesc) {
          const rawDesc = cleanHtmlText(ogDesc[1]);
          const exactCommMatch = rawDesc.match(/(\d[\d,]*)\s*comments?/i);
          if (exactCommMatch && !/\d+[.,]\d+[kmKM]/.test(rawDesc)) {
            comments = parseExactInteger(exactCommMatch[1]);
          }
        }
      }

      // 4. Shares (exact integer when present in SSR HTML; otherwise null)
      const shareMatch =
        html.match(/"share_count":\s*\{\s*"count":\s*(\d+)/i) ||
        html.match(/"shares":\s*\{\s*"count":\s*(\d+)/i) ||
        html.match(/"share_count":\s*(\d+)/i);
      if (shareMatch) {
        shares = Number.parseInt(shareMatch[1], 10);
      }

      // 5. Author / Page Name
      const ownerMatch =
        html.match(/"owner":\s*\{[^}]*"name":\s*"((?:[^"\\]|\\.)+)"/i) ||
        html.match(/"actors":\s*\[\s*\{\s*"name":\s*"((?:[^"\\]|\\.)+)"/i) ||
        html.match(/"author":\s*\{[^}]*"name":\s*"((?:[^"\\]|\\.)+)"/i);
      if (ownerMatch) {
        pageName = decodeJsonStringLiteral(ownerMatch[1]);
      } else {
        const ogTitle = html.match(
          /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i
        );
        if (ogTitle) {
          const titleText = cleanHtmlText(ogTitle[1]);
          const parts = titleText.split(/\s*\|\s*|\s*•\s*|\s*-\s*/);
          const candidate =
            parts.length > 1 ? parts[parts.length - 1].trim() : titleText.trim();
          if (candidate && candidate.toLowerCase() !== "facebook") {
            pageName = candidate;
          }
        }
      }

      // 6. Caption (unescape quotes, newlines, and unicode surrogate pairs)
      const msgMatch = html.match(
        /"message":\s*\{\s*"text":\s*"((?:[^"\\]|\\.)*)"/i
      );
      if (msgMatch && msgMatch[1]) {
        caption = decodeJsonStringLiteral(msgMatch[1]);
      } else {
        const ogDesc = html.match(
          /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i
        );
        if (ogDesc) {
          caption = cleanHtmlText(ogDesc[1]);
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
   * Workforce-compatible Instagram public embed/OpenGraph fallback via Axios.
   */
  async fetchInstagramPublic({
    postUrl,
    inferredCategory,
    pageName: fallbackPageName,
    pagePostId: fallbackPostId,
    graphError = null,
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
    let comments = null;
    let views = null;
    let caption = "";
    let thumbnail = "";
    let pageName = fallbackPageName || "@instagram";

    // Step 1: Public Instagram Embed (/embed/captioned/)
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
      const embedUnavailable =
        /link to this photo or video may be broken|post may have been removed|sorry, this page isn't available|page not found/i.test(
          html
        );

      if (!embedUnavailable) {
        const extracted = extractInstagramJsonMetrics(html, { isReel });
        isReel = extracted.isReel;
        if (extracted.views !== null) views = extracted.views;
        if (extracted.likes !== null) likes = extracted.likes;
        if (extracted.comments !== null) comments = extracted.comments;
        if (extracted.pageName) pageName = extracted.pageName;
        if (extracted.thumbnail) thumbnail = extracted.thumbnail;
        if (extracted.caption) caption = extracted.caption;
        if (!thumbnail) {
          const embedOgImg = extractMetaTagContent(html, ["og:image"]);
          if (embedOgImg) thumbnail = sanitizeThumbnailUrl(embedOgImg);
        }
      }
    } catch (err) {
      const classified = classifyAxiosOrMetaError(err);
      if (classified.retryable) throw classified;
    }

    // Step 2: Canonical post OpenGraph + SSR extraction whenever metrics, thumbnail, or caption are missing.
    // Must still run even if /embed/captioned/ returned an embed-disabled placeholder.
    if (
      (likes === null && comments === null && (!isReel || views === null)) ||
      !thumbnail ||
      !caption
    ) {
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

        const extractedOgJson = extractInstagramJsonMetrics(ogHtml, { isReel });
        const isGenericPageName =
          !pageName || pageName === "@instagram" || pageName === "Instagram Page";
        if (extractedOgJson.isReel) isReel = true;
        if (views === null && extractedOgJson.views !== null) {
          views = extractedOgJson.views;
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
          const likeM = descContent.match(/(\d[\d,.KMkm]*)\s*likes?/i);
          const commM = descContent.match(/(\d[\d,.KMkm]*)\s*comments?/i);
          const userM = descContent.match(/-\s*@?([a-zA-Z0-9_.]+)\s+on\s+/i);
          const capM = descContent.match(/:\s*"([\s\S]+)"\s*\.?$/);

          if (likes === null && !extractedOgJson.likesHidden && likeM) {
            likes = parseExactInteger(likeM[1]);
          }
          if (comments === null && commM) {
            comments = parseExactInteger(commM[1]);
          }
          if (
            (!pageName ||
              pageName === "@instagram" ||
              pageName === "Instagram Page") &&
            userM
          ) {
            pageName = `@${userM[1]}`;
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
          reason: isReel
            ? views !== null
              ? ""
              : "Video view count unavailable."
            : "Views are not provided by the platform for static Instagram posts.",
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
      dataSource: "Instagram Public Live Data",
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
      const shortcode = extractInstagramShortcode(postUrl);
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
