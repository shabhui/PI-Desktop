/** Per-parent running delegate limit, independent of provider request capacity. */
export const DEFAULT_SUBAGENT_CONCURRENCY = 10;
export const MAX_CONFIGURED_SUBAGENT_CONCURRENCY = 64;

export function isSubagentConcurrencyLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) &&
    value >= 1 && value <= MAX_CONFIGURED_SUBAGENT_CONCURRENCY;
}

/** Legacy or malformed stored settings retain the shipped default. */
export function normalizeSubagentConcurrencyLimit(value: unknown): number {
  return isSubagentConcurrencyLimit(value) ? value : DEFAULT_SUBAGENT_CONCURRENCY;
}
