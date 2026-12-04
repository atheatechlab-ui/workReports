import fs from "node:fs";
import axios from "axios";
import { extractInstagramShortcode } from "../utils/urlNormalizer.js";

const DEFAULT_SYSTEM_BROWSERS = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

const GENERIC_USERNAMES = new Set([
  "",
  "instagram",
  "instagram page",
  "@instagram",
  "explore",
  "reels",
  "reel",
  "p",
  "accounts",
]);

function setBoundedCache(map, key, value, maxSize = 400) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function cleanInstagramUsername(raw = "") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^@+/, "")
    .split(/[/?#\s]/)[0]
    .trim();
  if (!cleaned || GENERIC_USERNAMES.has(cleaned.toLowerCase())) {
    return "";
  }
  if (!/^[a-zA-Z0-9._]{1,60}$/.test(cleaned)) {
    return "";
  }
  return cleaned;
}

/**
 * Extracts creator username cleanly from canonical Reel OpenGraph/embed HTML.
 */
export function extractInstagramUsernameFromHtml(html = "") {
  if (!html || typeof html !== "string") return "";

  const ogUrlMatch = html.match(
    /<meta[^>]+property=["']og:url["'][^>]+content=["']https?:\/\/(?:www\.)?instagram\.com\/([a-zA-Z0-9._]+)\/(?:reel|reels|p)\//i
  );
  if (ogUrlMatch?.[1]) {
    const candidate = cleanInstagramUsername(ogUrlMatch[1]);
    if (candidate) return candidate;
  }

  const descMatch = html.match(
    /(?:og:description|description)["'][^>]*content=["'][^"']*?-\s*@?([a-zA-Z0-9._]+)\s+on\s+/i
  );
  if (descMatch?.[1]) {
    const candidate = cleanInstagramUsername(descMatch[1]);
    if (candidate) return candidate;
  }

  const jsonUserMatch = html.match(
    /(?:\\*"|")username(?:\\*"|")\s*:\s*(?:\\*"|")([a-zA-Z0-9._]+)(?:\\*"|")/i
  );
  if (jsonUserMatch?.[1]) {
    const candidate = cleanInstagramUsername(jsonUserMatch[1]);
    if (candidate) return candidate;
  }

  return "";
}

/**
 * Parses displayed Instagram view counts cleanly, distinguishing exact integers
 * ("392", "1,456") from abbreviated display notation ("26.5K", "1.2M").
 */
export function parseDisplayViewCount(rawText = "") {
  const cleaned = String(rawText || "")
    .replace(/views?|plays?/gi, "")
    .trim();
  if (!cleaned) return null;

  const exactMatch = cleaned.match(/^(\d[\d,]*)$/);
  if (exactMatch) {
    const num = Number.parseInt(exactMatch[1].replace(/,/g, ""), 10);
    if (Number.isFinite(num) && num >= 0) {
      return {
        views: num,
        precision: "exact",
        rawText: cleaned,
        note: "",
      };
    }
    return null;
  }

  const abbrMatch = cleaned.match(/^(\d+(?:\.\d+)?)\s*([KMB])$/i);
  if (abbrMatch) {
    const num = Number.parseFloat(abbrMatch[1]);
    const suffix = abbrMatch[2].toUpperCase();
    const mult =
      suffix === "K" ? 1e3 : suffix === "M" ? 1e6 : 1e9;
    if (Number.isFinite(num) && num >= 0) {
      return {
        views: Math.round(num * mult),
        precision: "abbreviated",
        rawText: cleaned,
        note: `Instagram UI displayed abbreviated count "${cleaned}"; exact unrounded integer was not exposed.`,
      };
    }
  }

  return null;
}

/**
 * Parses Instagram JSON payloads (`<script type="application/json">` SSR or `/api/graphql`)
 * via structural object traversal so each `play_count` is bound strictly to its own `code`.
 */
export function extractGridItemsFromJsonString(jsonText = "") {
  const entries = new Map();
  let hasNextPage = false;
  let endCursor = null;

  if (!jsonText || typeof jsonText !== "string") {
    return { entries, hasNextPage, endCursor };
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { entries, hasNextPage, endCursor };
  }

  const stack = [parsed];
  const seen = new Set();

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (seen.has(node)) continue;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        stack.push(node[i]);
      }
      continue;
    }

    if ("has_next_page" in node && typeof node.has_next_page === "boolean") {
      if (node.has_next_page) hasNextPage = true;
      if (typeof node.end_cursor === "string" && node.end_cursor) {
        endCursor = node.end_cursor;
      }
    }

    // Bind play_count strictly within the same media object holding `code`
    if (typeof node.code === "string" && node.code.trim()) {
      const code = node.code.trim();
      const rawPlay =
        typeof node.play_count === "number" && Number.isFinite(node.play_count)
          ? Math.trunc(node.play_count)
          : typeof node.ig_play_count === "number" &&
              Number.isFinite(node.ig_play_count)
            ? Math.trunc(node.ig_play_count)
            : typeof node.view_count === "number" &&
                Number.isFinite(node.view_count) &&
                node.product_type === "clips"
              ? Math.trunc(node.view_count)
              : null;

      if (rawPlay !== null && rawPlay >= 0) {
        entries.set(code, {
          shortcode: code,
          views: rawPlay,
          precision: "exact",
          rawText: String(rawPlay),
          source: "instagram_reels_grid_json",
        });
      }
    }

    const values = Object.values(node);
    for (let i = 0; i < values.length; i += 1) {
      if (values[i] && typeof values[i] === "object") {
        stack.push(values[i]);
      }
    }
  }

  return { entries, hasNextPage, endCursor };
}

/**
 * Inspects full SSR HTML of `https://www.instagram.com/{username}/reels/`
 * for embedded JSON media items and profile accessibility status.
 */
export function extractGridFromSsrHtml(html = "") {
  const str = String(html || "");
  const entries = new Map();
  let hasNextPage = false;
  let endCursor = null;

  const isPrivate =
    /"is_private"\s*:\s*true/i.test(str) ||
    /this account is private/i.test(str);
  const isUnavailable =
    /sorry,\s*this page isn't available|the link you followed may be broken/i.test(
      str
    );

  if (isPrivate) {
    return {
      status: "private",
      entries,
      hasNextPage: false,
      endCursor: null,
      reason: "Creator Instagram account is private.",
    };
  }
  if (isUnavailable) {
    return {
      status: "unavailable",
      entries,
      hasNextPage: false,
      endCursor: null,
      reason: "Creator Instagram profile page is unavailable or deleted.",
    };
  }

  const scriptRegex =
    /<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRegex.exec(str)) !== null) {
    const body = match[1];
    if (!body || (!body.includes("play_count") && !body.includes("has_next_page"))) {
      continue;
    }
    const extracted = extractGridItemsFromJsonString(body);
    for (const [code, item] of extracted.entries.entries()) {
      entries.set(code, item);
    }
    if (extracted.hasNextPage) hasNextPage = true;
    if (extracted.endCursor) endCursor = extracted.endCursor;
  }

  return {
    status: "ok",
    entries,
    hasNextPage,
    endCursor,
    reason: "",
  };
}

/**
 * Matches a Reel strictly by its exact shortcode in the loaded Reels Grid map.
 * Never uses grid order/index or neighboring Reels as a fallback.
 */
export function matchInstagramGridReelByShortcode(entriesMap, shortcode = "") {
  const cleanCode = String(shortcode || "").trim();
  if (!entriesMap || !cleanCode) return null;
  if (entriesMap.has(cleanCode)) {
    return entriesMap.get(cleanCode);
  }
  for (const [key, item] of entriesMap.entries()) {
    if (key.toLowerCase() === cleanCode.toLowerCase()) {
      return item;
    }
  }
  return null;
}

export function findSystemChromiumPath(explicitPath = "") {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  if (
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH &&
    fs.existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)
  ) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  for (const p of DEFAULT_SYSTEM_BROWSERS) {
    if (fs.existsSync(p)) return p;
  }
  return "";
}

export class InstagramGridService {
  constructor(options = {}) {
    this.httpClient =
      options.httpClient ||
      axios.create({
        timeout: 15000,
        maxRedirects: 5,
        validateStatus: (status) => status >= 200 && status < 400,
      });
    this.executablePath =
      options.executablePath !== undefined
        ? options.executablePath
        : findSystemChromiumPath();
    this.disableBrowser = Boolean(options.disableBrowser);
    this.gridCacheTtlMs = options.gridCacheTtlMs || 15 * 60 * 1000;
    this.gridCache = new Map();
    this.pendingGridFetches = new Map();
    this.browserPromise = null;
    this.customBrowserRunner = options.browserGridLoader || null;
  }

  async getBrowser() {
    if (this.disableBrowser || !this.executablePath) return null;
    if (!this.browserPromise) {
      this.browserPromise = import("playwright-core")
        .then(({ chromium }) =>
          chromium.launch({
            executablePath: this.executablePath,
            headless: true,
            args: [
              "--no-sandbox",
              "--disable-dev-shm-usage",
              "--disable-blink-features=AutomationControlled",
            ],
          })
        )
        .catch((err) => {
          this.browserPromise = null;
          throw err;
        });
    }
    return this.browserPromise;
  }

  async close() {
    if (this.browserPromise) {
      const b = await this.browserPromise.catch(() => null);
      this.browserPromise = null;
      if (b) await b.close().catch(() => {});
    }
  }

  async fetchGridWithBrowser(
    username,
    {
      targetShortcode = null,
      targetShortcodes = null,
      maxScrolls = 8,
      initialEntries = null,
    } = {}
  ) {
    const gridUrl = `https://www.instagram.com/${username}/reels/`;
    if (this.customBrowserRunner) {
      return this.customBrowserRunner(username, {
        targetShortcode,
        targetShortcodes,
        maxScrolls,
        initialEntries,
      });
    }

    const targetsList = [];
    if (targetShortcode) targetsList.push(targetShortcode);
    if (targetShortcodes) {
      for (const sc of targetShortcodes) {
        if (sc) targetsList.push(sc);
      }
    }
    const allTargetsMatched = (entriesMap) =>
      targetsList.length > 0 &&
      targetsList.every((sc) => Boolean(matchInstagramGridReelByShortcode(entriesMap, sc)));

    const browser = await this.getBrowser();
    if (!browser) {
      return {
        status: "browser_unavailable",
        entries: initialEntries || new Map(),
        loginGated: false,
        reachedEnd: false,
        sourceUrl: gridUrl,
        reason: "Headless Chromium is unavailable for scrolling paginated Reels Grid.",
      };
    }

    const entries = new Map(initialEntries || []);
    let loginGated = false;
    let reachedEnd = false;
    let status = "ok";
    let reason = "";

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: "en-US",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    });

    try {
      const page = await context.newPage();
      await page.route("**/*", (route) => {
        const type = route.request().resourceType();
        if (type === "image" || type === "media" || type === "font") {
          return route.abort();
        }
        return route.continue();
      });

      page.on("response", async (res) => {
        const resUrl = res.url();
        if (!resUrl.includes("graphql")) return;
        try {
          const text = await res.text();
          if (!text || !text.includes("play_count")) return;
          const extracted = extractGridItemsFromJsonString(text);
          for (const [code, item] of extracted.entries.entries()) {
            entries.set(code, item);
          }
        } catch {
          // Ignore non-JSON or aborted GraphQL chunks
        }
      });

      await page.goto(gridUrl, { waitUntil: "domcontentloaded", timeout: 25000 });
      const currentUrl = page.url();
      if (/\/accounts\/login/i.test(currentUrl)) {
        return {
          status: "login_required",
          entries,
          loginGated: true,
          reachedEnd: false,
          sourceUrl: gridUrl,
          reason: "Instagram redirected creator Reels Grid to login page.",
        };
      }

      await page.waitForSelector('a[href*="/reel/"]', { timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(800);

      // Harvest initial SSR script tags & rendered DOM cards
      const ssrScripts = await page
        .evaluate(() =>
          [...document.querySelectorAll('script[type="application/json"]')].map(
            (s) => s.textContent || ""
          )
        )
        .catch(() => []);
      for (const body of ssrScripts) {
        if (body.includes("play_count")) {
          const ext = extractGridItemsFromJsonString(body);
          for (const [code, item] of ext.entries.entries()) {
            entries.set(code, item);
          }
        }
      }

      const collectDomFallback = async () => {
        const domCards = await page
          .evaluate(() => {
            const links = [...document.querySelectorAll('a[href*="/reel/"]')];
            return links.map((a) => {
              const href = a.getAttribute("href") || "";
              const sc = href.match(/\/reel\/([A-Za-z0-9_-]+)/)?.[1] || "";
              const icon = a.querySelector(
                'svg[aria-label*="View Count"], svg[aria-label*="view"]'
              );
              const rawText = icon
                ? icon.closest("div")?.parentElement?.innerText ||
                  a.innerText ||
                  ""
                : "";
              return { sc, rawText: rawText.replace(/\s+/g, " ").trim() };
            });
          })
          .catch(() => []);

        for (const card of domCards) {
          if (!card.sc || entries.has(card.sc)) continue;
          const parsed = parseDisplayViewCount(card.rawText);
          if (parsed) {
            entries.set(card.sc, {
              shortcode: card.sc,
              views: parsed.views,
              precision: parsed.precision,
              rawText: parsed.rawText,
              source: "instagram_reels_grid_dom",
              reason: parsed.note || "",
            });
          }
        }

        const pageFlags = await page
          .evaluate(() => {
            const txt = document.body?.innerText || "";
            return {
              seeMoreLoginWall: /see more posts|log in to see more|sign up to see/i.test(
                txt
              ),
              isPrivate: /this account is private/i.test(txt),
              unavailable: /sorry,\s*this page isn't available/i.test(txt),
              linkCount: document.querySelectorAll('a[href*="/reel/"]').length,
            };
          })
          .catch(() => ({
            seeMoreLoginWall: false,
            isPrivate: false,
            unavailable: false,
            linkCount: 0,
          }));
        return pageFlags;
      };

      let flags = await collectDomFallback();
      if (flags.isPrivate) {
        return {
          status: "private",
          entries,
          loginGated: false,
          reachedEnd: true,
          sourceUrl: gridUrl,
          reason: "Creator Instagram account is private.",
        };
      }
      if (flags.unavailable) {
        return {
          status: "unavailable",
          entries,
          loginGated: false,
          reachedEnd: true,
          sourceUrl: gridUrl,
          reason: "Creator Instagram Reels page is unavailable.",
        };
      }

      let prevSize = entries.size;
      let stagnantRounds = 0;

      for (let round = 0; round < maxScrolls; round += 1) {
        if (allTargetsMatched(entries)) {
          break;
        }
        if (flags.seeMoreLoginWall) {
          loginGated = true;
          break;
        }

        await page
          .evaluate(() => {
            const links = document.querySelectorAll('a[href*="/reel/"]');
            const last = links[links.length - 1];
            if (last) last.scrollIntoView({ behavior: "instant", block: "end" });
            let p = last?.parentElement;
            while (p) {
              if (p.scrollHeight > p.clientHeight + 20) {
                p.scrollTop = p.scrollHeight;
              }
              p = p.parentElement;
            }
          })
          .catch(() => {});

        // Poll briefly for GraphQL/DOM growth instead of always sleeping a fixed 1.8s
        for (let tick = 0; tick < 6; tick += 1) {
          await page.waitForTimeout(300);
          if (entries.size > prevSize || allTargetsMatched(entries)) break;
        }
        flags = await collectDomFallback();

        if (entries.size > prevSize) {
          prevSize = entries.size;
          stagnantRounds = 0;
        } else {
          stagnantRounds += 1;
          if (flags.seeMoreLoginWall) {
            loginGated = true;
            break;
          }
          if (stagnantRounds >= 2) {
            reachedEnd = true;
            break;
          }
        }
      }

      if (flags.seeMoreLoginWall) loginGated = true;
      if (loginGated && (targetsList.length === 0 || !allTargetsMatched(entries))) {
        status = "login_gated";
        reason = `Instagram login gate ("See more posts") reached after ${entries.size} Reels; target Reel requires login.`;
      }
    } catch (err) {
      status = "error";
      reason = err.message || "Failed while loading Instagram Reels Grid.";
    } finally {
      await context.close().catch(() => {});
    }

    return {
      status,
      entries,
      loginGated,
      reachedEnd,
      sourceUrl: gridUrl,
      reason,
    };
  }

  /**
   * Loads and caches the public `/{username}/reels/` grid for a creator.
   * Starts with lightweight SSR HTTP (resolving up to 12 newest Reels in ~0.3s)
   * and escalates to Playwright pagination only when needed.
   */
  async getCreatorGrid(
    rawUsername,
    { targetShortcode = null, maxScrolls = 8, forceRefresh = false } = {}
  ) {
    const username = cleanInstagramUsername(rawUsername);
    if (!username) {
      return {
        status: "username_missing",
        entries: new Map(),
        loginGated: false,
        reachedEnd: false,
        sourceUrl: "",
        reason: "Instagram creator username could not be resolved.",
      };
    }

    const cacheKey = username.toLowerCase();
    const cached = !forceRefresh ? this.gridCache.get(cacheKey) : null;
    if (cached && Date.now() < cached.expiresAt) {
      const hasTarget =
        !targetShortcode ||
        Boolean(matchInstagramGridReelByShortcode(cached.entries, targetShortcode));
      if (hasTarget || cached.loginGated || cached.reachedEnd || cached.status !== "ok") {
        return cached;
      }
    }

    if (this.pendingGridFetches.has(cacheKey)) {
      return this.pendingGridFetches.get(cacheKey);
    }

    const runPromise = (async () => {
      const gridUrl = `https://www.instagram.com/${username}/reels/`;
      try {
        let ssrResult = {
          status: "ok",
          entries: new Map(),
          hasNextPage: false,
          reason: "",
        };

        try {
          const res = await this.httpClient.get(gridUrl, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
              Accept:
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
              "Accept-Language": "en-US,en;q=0.9",
              "Sec-Fetch-Dest": "document",
              "Sec-Fetch-Mode": "navigate",
              "Sec-Fetch-Site": "none",
            },
          });
          const finalUrl = res.request?.res?.responseUrl || gridUrl;
          if (/\/accounts\/login/i.test(finalUrl)) {
            const out = {
              status: "login_required",
              entries: new Map(),
              loginGated: true,
              reachedEnd: false,
              sourceUrl: gridUrl,
              reason: "Instagram redirected creator Reels Grid to login.",
              expiresAt: Date.now() + this.gridCacheTtlMs,
            };
            setBoundedCache(this.gridCache, cacheKey, out);
            return out;
          }
          ssrResult = extractGridFromSsrHtml(String(res.data || ""));
        } catch (httpErr) {
          const status = httpErr?.response?.status;
          if (status === 404) {
            const out = {
              status: "unavailable",
              entries: new Map(),
              loginGated: false,
              reachedEnd: true,
              sourceUrl: gridUrl,
              reason: "Creator Instagram Reels page returned 404.",
              expiresAt: Date.now() + this.gridCacheTtlMs,
            };
            setBoundedCache(this.gridCache, cacheKey, out);
            return out;
          }
          if (status === 429) {
            const err = new Error("Instagram Reels Grid rate limited (429).");
            err.code = "HTTP_429";
            err.retryable = true;
            throw err;
          }
        }

        if (ssrResult.status === "private" || ssrResult.status === "unavailable") {
          const out = {
            ...ssrResult,
            loginGated: false,
            reachedEnd: true,
            sourceUrl: gridUrl,
            expiresAt: Date.now() + this.gridCacheTtlMs,
          };
          setBoundedCache(this.gridCache, cacheKey, out);
          return out;
        }

        const matchedInSsr =
          targetShortcode &&
          matchInstagramGridReelByShortcode(ssrResult.entries, targetShortcode);

        if (matchedInSsr || (!ssrResult.hasNextPage && ssrResult.entries.size > 0)) {
          const out = {
            status: "ok",
            entries: ssrResult.entries,
            loginGated: false,
            reachedEnd: !ssrResult.hasNextPage,
            sourceUrl: gridUrl,
            reason: "",
            expiresAt: Date.now() + this.gridCacheTtlMs,
          };
          setBoundedCache(this.gridCache, cacheKey, out);
          return out;
        }

        // SSR either lacked script items or creator has >12 Reels and target is older
        const browserResult = await this.fetchGridWithBrowser(username, {
          targetShortcode,
          maxScrolls,
          initialEntries: ssrResult.entries,
        });
        const out = {
          ...browserResult,
          expiresAt: Date.now() + this.gridCacheTtlMs,
        };
        setBoundedCache(this.gridCache, cacheKey, out);
        return out;
      } finally {
        this.pendingGridFetches.delete(cacheKey);
      }
    })();

    this.pendingGridFetches.set(cacheKey, runPromise);
    return runPromise;
  }

  /**
   * Resolves the exact displayed Reel Views for `shortcode` from `/{username}/reels/`.
   */
  async getReelGridViews({
    username = "",
    shortcode = "",
    postUrl = "",
    maxScrolls = 8,
    forceRefresh = false,
  } = {}) {
    const cleanCode =
      String(shortcode || "").trim() || extractInstagramShortcode(postUrl) || "";
    if (!cleanCode) {
      return {
        matched: false,
        views: null,
        precision: null,
        rawText: null,
        errorCode: "INVALID_INSTAGRAM_URL",
        sourceUrl: "",
        reason: "Could not determine Reel shortcode for grid lookup.",
      };
    }

    const cleanUser = cleanInstagramUsername(username);
    if (!cleanUser) {
      return {
        matched: false,
        views: null,
        precision: null,
        rawText: null,
        errorCode: "IG_USERNAME_UNRESOLVED",
        sourceUrl: "",
        reason:
          "Instagram creator username unavailable; cannot look up /{username}/reels/ grid.",
      };
    }

    const grid = await this.getCreatorGrid(cleanUser, {
      targetShortcode: cleanCode,
      maxScrolls,
      forceRefresh,
    });

    const match = matchInstagramGridReelByShortcode(grid.entries, cleanCode);
    if (match) {
      return {
        matched: true,
        views: match.views,
        precision: match.precision,
        rawText: match.rawText,
        source: match.source,
        errorCode: null,
        sourceUrl: `https://www.instagram.com/${cleanUser}/reels/`,
        postPermalink: `https://www.instagram.com/${cleanUser}/reel/${cleanCode}/`,
        reason:
          match.precision === "abbreviated"
            ? match.reason ||
              `Abbreviated grid display (${match.rawText}); exact integer unavailable.`
            : "",
      };
    }

    let errorCode = "IG_GRID_REEL_NOT_FOUND";
    let reason = `Reel ${cleanCode} was not found in loaded @${cleanUser} Reels Grid (${grid.entries.size} Reels checked).`;
    if (grid.status === "private") {
      errorCode = "IG_PROFILE_PRIVATE";
      reason = grid.reason;
    } else if (grid.status === "login_required" || grid.status === "login_gated" || grid.loginGated) {
      errorCode = "IG_GRID_LOGIN_GATED";
      reason =
        grid.reason ||
        `Instagram login wall gated @${cleanUser} Reels Grid after ${grid.entries.size} Reels before reaching ${cleanCode}.`;
    } else if (grid.status === "unavailable") {
      errorCode = "IG_PROFILE_UNAVAILABLE";
      reason = grid.reason;
    } else if (grid.reason) {
      reason = grid.reason;
    }

    return {
      matched: false,
      views: null,
      precision: null,
      rawText: null,
      errorCode,
      sourceUrl: grid.sourceUrl || `https://www.instagram.com/${cleanUser}/reels/`,
      reason,
    };
  }
}

export const instagramGridService = new InstagramGridService();
