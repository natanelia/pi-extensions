/**
 * Model id mapping for the Gemini Enterprise (Business AI Code) backend.
 *
 * Kept free of imports so it stays a pure data + mapping module and can be unit tested
 * without a TypeScript loader.
 */

/**
 * Runtime ids this backend accepts as `aicode.experience`, verified against the live API.
 * Claude and gpt-oss ids return 404 here and must stay on cloudcode-pa.
 */
export const ENTERPRISE_EXPERIENCES: ReadonlySet<string> = new Set([
  "gemini-3.8-flash-low",
  "gemini-3.8-flash-medium",
  "gemini-3.8-flash-high",
  "gemini-3.7-flash-low",
  "gemini-3.7-flash-medium",
  "gemini-3.7-flash-high",
  "gemini-3.6-flash-low",
  "gemini-3.6-flash-medium",
  "gemini-3.6-flash-high",
  "gemini-3.5-flash-extra-low",
  "gemini-3.5-flash-low",
  "gemini-3.5-flash-high",
  "gemini-3.1-pro-low",
  "gemini-3.1-pro-high",
  "gemini-3.1-flash-lite",
]);

/** pi runtime ids that name the same model under a different id on this backend. */
const EXPERIENCE_ALIASES: Readonly<Record<string, string>> = {
  "gemini-pro-agent": "gemini-3.1-pro-high",
  "gemini-3-flash-agent": "gemini-3.5-flash-high",
};

/** `*-tiered` carries effort in thinkingConfig; here effort selects the experience instead. */
function tieredExperience(prefix: string, effort: string | undefined): string {
  if (effort === "high" || effort === "xhigh") return `${prefix}-high`;
  if (effort === "medium") return `${prefix}-medium`;
  return `${prefix}-low`;
}

/** Map a pi runtime model id to an `aicode.experience`, or undefined if unsupported here. */
export function toEnterpriseExperience(
  runtimeModel: string,
  effort: string | undefined,
): string | undefined {
  if (runtimeModel === "gemini-3.8-flash-tiered") {
    return tieredExperience("gemini-3.8-flash", effort);
  }
  if (runtimeModel === "gemini-3.7-flash-tiered") {
    return tieredExperience("gemini-3.7-flash", effort);
  }
  if (runtimeModel === "gemini-3.6-flash-tiered") {
    return tieredExperience("gemini-3.6-flash", effort);
  }
  const aliased = EXPERIENCE_ALIASES[runtimeModel] ?? runtimeModel;
  return ENTERPRISE_EXPERIENCES.has(aliased) ? aliased : undefined;
}
