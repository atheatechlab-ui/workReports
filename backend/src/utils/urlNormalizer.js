const TRACKING_QUERY_PARAMS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "igshid",
  "mibextid",
  "ref",
  "sfnsn",
  "s",
  "source",
];

const IGNORE_HANDLE_SEGMENTS = new Set([
  "reel",
  "reels",
  "p",
  "watch",
  "videos",
  "video",
  "posts",
  "photos",
  "photo",
  "photo.php",
  "tv",
  "share",
  "story.php",
  "permalink.php",
]);

export function extractInstagramShortcode(url) {
  if (!url || typeof url !== "string") return null;
  try {
    const parsed = new URL(url.startsWith("http") ? url : `https://${url}`);
    const parts = parsed.pathname.split("/").filter(Boolean);
    for (const marker of ["reel", "reels", "p", "tv"]) {
      const idx = parts.indexOf(marker);
      if (idx !== -1 && parts[idx + 1]) {
        return parts[idx + 1];
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function extractPagePostId(url, platform) {
  if (!url) return "";
  if (platform === "Instagram") {
    return extractInstagramShortcode(url) || "";
  }
  try {
    const parsed = new URL(url);
    const fbid =
      parsed.searchParams.get("fbid") ||
      parsed.searchParams.get("story_fbid") ||
      parsed.searchParams.get("v");
    if (fbid) return fbid;
    const parts = parsed.pathname.split("/").filter(Boolean);
    return parts[parts.length - 1] || "";
  } catch {
    return "";
  }
}

/**
 * Normalizes and validates a social post URL for Instagram or Facebook.
 * Strips tracking query params and normalizes host/path for reliable deduplication.
 */
export function normalizeSocialUrl(inputUrl) {
  if (!inputUrl || typeof inputUrl !== "string") {
    return {
      isValid: false,
      errorCode: "INVALID_URL",
      error: "URL is required and must be a string.",
    };
  }

  const raw = inputUrl.trim();
  if (!raw) {
    return {
      isValid: false,
      originalUrl: raw,
      errorCode: "INVALID_URL",
      error: "Empty URL provided.",
    };
  }

  let parsedUrl;
  try {
    const withProtocol =
      raw.startsWith("http://") || raw.startsWith("https://")
        ? raw
        : `https://${raw}`;
    parsedUrl = new URL(withProtocol);
  } catch {
    return {
      isValid: false,
      originalUrl: raw,
      errorCode: "INVALID_URL",
      error: "Invalid URL format.",
    };
  }

  if (!["http:", "https:"].includes(parsedUrl.protocol)) {
    return {
      isValid: false,
      originalUrl: raw,
      errorCode: "INVALID_URL",
      error: "Only http and https URLs are supported.",
    };
  }

  const host = parsedUrl.hostname.toLowerCase().replace(/^www\./, "");
  let platform = null;

  if (host === "instagram.com" || host.endsWith(".instagram.com") || host === "instagr.am") {
    platform = "Instagram";
  } else if (
    host === "facebook.com" ||
    host.endsWith(".facebook.com") ||
    host === "fb.watch" ||
    host === "fb.com"
  ) {
    platform = "Facebook";
  } else {
    return {
      isValid: false,
      originalUrl: raw,
      errorCode: "UNSUPPORTED_PLATFORM",
      error: `Unsupported host "${host}". Only Instagram and Facebook URLs are supported.`,
    };
  }

  for (const param of TRACKING_QUERY_PARAMS) {
    parsedUrl.searchParams.delete(param);
  }

  let path = parsedUrl.pathname || "/";
  if (!path.endsWith("/") && !/\.php$/i.test(path)) {
    path = `${path}/`;
  }

  const segments = path.split("/").filter(Boolean);
  if (segments.length === 0 && !parsedUrl.searchParams.toString()) {
    return {
      isValid: false,
      originalUrl: raw,
      errorCode: "INVALID_POST_PATH",
      error: "URL points to platform root rather than a specific post or reel.",
    };
  }

  const pathLower = path.toLowerCase();
  let inferredCategory = "Static Post";

  if (platform === "Instagram") {
    if (
      pathLower.includes("/reel/") ||
      pathLower.includes("/reels/") ||
      pathLower.includes("/tv/")
    ) {
      inferredCategory = "Reel";
    } else if (pathLower.includes("/p/")) {
      inferredCategory = "Static Post";
    }
  } else if (platform === "Facebook") {
    if (
      pathLower.includes("/reel/") ||
      pathLower.includes("/reels/") ||
      pathLower.includes("/watch") ||
      pathLower.includes("/videos/") ||
      pathLower.includes("/video/") ||
      pathLower.includes("/share/r/") ||
      pathLower.includes("/share/v/") ||
      host === "fb.watch"
    ) {
      inferredCategory = "Reel";
    } else {
      inferredCategory = "Static Post";
    }
  }

  let pageName = `${platform} Page`;
  let pageUrl = `https://${host}`;
  if (
    segments.length > 0 &&
    !IGNORE_HANDLE_SEGMENTS.has(segments[0].toLowerCase())
  ) {
    const handle = segments[0];
    pageName = platform === "Instagram" ? `@${handle}` : handle;
    pageUrl = `https://${host}/${handle}`;
  }

  parsedUrl.searchParams.sort();
  const queryStr = parsedUrl.searchParams.toString();
  const normalizedUrl = `https://${host}${path}${queryStr ? `?${queryStr}` : ""}`;

  return {
    isValid: true,
    originalUrl: raw,
    normalizedUrl,
    platform,
    inferredCategory,
    pageName,
    pageUrl,
    pagePostId: extractPagePostId(normalizedUrl, platform),
  };
}
