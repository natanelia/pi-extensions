import { setLastError } from "../diagnostics/diagnostics.js";
import { assertSafeApiBaseUrl, safeError } from "../utils/security.js";
import { antigravityEnv, isRecord } from "../utils/util.js";
import { toEnterpriseExperience } from "./experiences.js";

export { toEnterpriseExperience };
export { ENTERPRISE_EXPERIENCES } from "./experiences.js";

/**
 * Gemini Enterprise (Business AI Code) backend.
 *
 * Enterprise-licensed accounts bill generation against a separate pool from
 * `cloudcode-pa.googleapis.com`. The Antigravity IDE sends generation here and only
 * fetches the model catalog from cloudcode-pa, which is why an account can show a full
 * enterprise bar while cloudcode-pa returns 429 for the same model.
 *
 * Differences from the cloudcode-pa contract:
 *  - project and location live in the path, not the body
 *  - the model id goes in `aicode.experience`; the `model` field is the consumer branch
 *    of the same `oneof` and is rejected here
 *  - `entitlement.userTier` is required
 *  - the request body is flat (no `request` wrapper) and rejects unknown fields
 */
export const DEFAULT_ENTERPRISE_ENDPOINT = "https://businessaicode.googleapis.com";
const DEFAULT_USER_TIER = "gcp-ge-plus-tier";
const DEFAULT_LOCATION = "global";
const ENTERPRISE_USER_AGENT =
  "antigravity/hub/2.9.1 (aidev_client; os_type=darwin; arch=arm64; cl=967871920)";

const QUOTA_CACHE_TTL_MS = 30 * 60 * 1000;
const PROBE_TIMEOUT_MS = 8000;

export function enterpriseEndpoint(): string {
  const explicit = antigravityEnv("ENTERPRISE_BASE_URL")?.trim();
  return explicit ? assertSafeApiBaseUrl(explicit) : DEFAULT_ENTERPRISE_ENDPOINT;
}

export function enterpriseUserTier(): string {
  return antigravityEnv("USER_TIER")?.trim() || DEFAULT_USER_TIER;
}

export function enterpriseLocation(): string {
  return antigravityEnv("ENTERPRISE_LOCATION")?.trim() || DEFAULT_LOCATION;
}

/** Escape hatch: force every request back onto cloudcode-pa. */
export function isEnterpriseEnabled(): boolean {
  return antigravityEnv("DISABLE_ENTERPRISE") !== "1";
}

function resourceParent(projectId: string): string {
  return `projects/${projectId}/locations/${enterpriseLocation()}`;
}

export function enterpriseStreamUrl(projectId: string): string {
  return `${enterpriseEndpoint()}/v1beta/${resourceParent(projectId)}:streamGenerateContent?alt=sse`;
}

function enterpriseQuotaUrl(projectId: string): string {
  const tier = encodeURIComponent(enterpriseUserTier());
  return `${enterpriseEndpoint()}/v1beta/${resourceParent(projectId)}:fetchQuotaStatus?entitlement.userTier=${tier}`;
}

export function enterpriseHeaders(token: string, projectId: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "User-Agent": ENTERPRISE_USER_AGENT,
    "X-Goog-User-Project": projectId,
  };
}

const quotaCache = new Map<string, { data: unknown | undefined; expiresAt: number }>();
const inFlightQuota = new Map<string, Promise<unknown | undefined>>();

async function fetchQuotaUncached(token: string, projectId: string): Promise<unknown | undefined> {
  try {
    const res = await fetch(enterpriseQuotaUrl(projectId), {
      method: "GET",
      headers: { ...enterpriseHeaders(token, projectId), Accept: "application/json" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const data: unknown = await res.json();
    return isRecord(data) ? data : undefined;
  } catch (error) {
    setLastError(safeError(error));
    return undefined;
  }
}

/**
 * Enterprise quota for this project, or undefined when the account is not entitled.
 * Doubles as the backend availability probe: a 200 here means generation will be accepted.
 */
export async function getEnterpriseQuota(
  token: string,
  projectId: string,
): Promise<unknown | undefined> {
  if (!isEnterpriseEnabled()) return undefined;

  const cacheKey = `${token}::${projectId}`;
  const cached = quotaCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const inFlight = inFlightQuota.get(cacheKey);
  if (inFlight) return inFlight;

  const promise = fetchQuotaUncached(token, projectId).then((data) => {
    quotaCache.set(cacheKey, { data, expiresAt: Date.now() + QUOTA_CACHE_TTL_MS });
    return data;
  });
  inFlightQuota.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    inFlightQuota.delete(cacheKey);
    if (quotaCache.size > 32) {
      const now = Date.now();
      for (const [key, entry] of quotaCache) {
        if (entry.expiresAt <= now) quotaCache.delete(key);
      }
    }
  }
}

export async function isEnterpriseBackendAvailable(
  token: string,
  projectId: string,
): Promise<boolean> {
  return (await getEnterpriseQuota(token, projectId)) !== undefined;
}

export function clearEnterpriseCache(): void {
  quotaCache.clear();
}
