// Which failures are worth retrying, and which ones mean the whole night has to stop.
import { setTimeout as sleep } from "node:timers/promises";

const TEMPORARY = new RegExp(
  [
    "HTTP (429|5\\d\\d)",
    "answered (429|5\\d\\d)",
    "rate limit",
    "timeout",
    "timed out",
    "fetch failed",
    "could not resolve",
    "error connecting to",
    "connection (reset|refused|closed)",
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "EAI_AGAIN",
  ].join("|"),
  "i",
);

// Broken for every file: sign-in, missing tools, a full disk, a wrong clone.
const ENVIRONMENT = new RegExp(
  [
    "not found on PATH",
    "gh auth login",
    "bad credentials",
    "HTTP 40[13]",
    "answered 40[13]",
    "permission denied",
    "Dependency install failed",
    "Asset build failed",
    "origin of the Ghost clone",
    "ENOSPC",
    "no space left",
    "read-only file system",
  ].join("|"),
  "i",
);

// A service that stayed unreachable through every retry.
export class OutageError extends Error {}

export const isTemporary = (error) => TEMPORARY.test(error.message);
export const stopsNight = (error) => error instanceof OutageError || ENVIRONMENT.test(error.message);

// Waits twice as long before each retry. `onRetry` is told about every one, for the run log.
export async function withRetry(config, work, { onRetry, retryable = isTemporary } = {}) {
  for (let retry = 1; ; retry += 1) {
    try {
      return await work();
    } catch (error) {
      if (!retryable(error)) throw error;
      if (retry > config.retryLimit) throw new OutageError(error.message, { cause: error });
      const waitMs = config.retryDelayMs * 2 ** (retry - 1);
      onRetry?.({ retry, waitMs, reason: error.message });
      await sleep(waitMs);
    }
  }
}
