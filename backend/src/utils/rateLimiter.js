export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs an async worker fn over an array of items with bounded concurrency
 * and optional per-task pacing delay to respect external API rate limits.
 */
export async function runWithConcurrency(
  items,
  concurrency = 5,
  workerFn,
  delayMs = 0
) {
  const results = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await workerFn(items[idx], idx);
      if (delayMs > 0 && cursor < items.length) {
        await sleep(delayMs);
      }
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), items.length || 1);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/**
 * Parses Meta Graph API x-app-usage / x-business-use-case-usage headers
 * and returns a cooldown delay (ms) when usage exceeds 75%.
 */
export function computeMetaUsageCooldownMs(headers = {}) {
  try {
    const rawAppUsage = headers["x-app-usage"] || headers["x-business-use-case-usage"];
    if (!rawAppUsage) return 0;

    const parsed = JSON.parse(rawAppUsage);
    const metrics = Array.isArray(Object.values(parsed)[0])
      ? Object.values(parsed)[0][0]
      : parsed;

    const maxPct = Math.max(
      Number(metrics?.call_count || 0),
      Number(metrics?.total_cputime || 0),
      Number(metrics?.total_time || 0)
    );

    if (maxPct >= 95) return 5000;
    if (maxPct >= 85) return 2000;
    if (maxPct >= 75) return 750;
  } catch {
    // Ignore malformed header JSON
  }
  return 0;
}

export function computeBackoffMs(attempt, baseMs = 500, maxMs = 15000) {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.floor(Math.random() * 250);
  return exp + jitter;
}
