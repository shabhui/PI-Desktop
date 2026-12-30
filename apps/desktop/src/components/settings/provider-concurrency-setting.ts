export const MAX_PROVIDER_CONCURRENCY_LIMIT = 256;

export type ProviderConcurrencyLimitParse =
  | { valid: true; value: number | undefined }
  | { valid: false };

export function parseProviderConcurrencyLimit(input: string): ProviderConcurrencyLimitParse {
  const value = input.trim();
  if (!value) return { valid: true, value: undefined };
  if (!/^\d+$/.test(value)) return { valid: false };

  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_PROVIDER_CONCURRENCY_LIMIT
    ? { valid: true, value: limit }
    : { valid: false };
}

/** `0` is the Host update sentinel for clearing an existing limit. */
export function providerConcurrencyLimitUpdate(input: string, currentValue?: number): number | undefined {
  const parsed = parseProviderConcurrencyLimit(input);
  if (!parsed.valid) return undefined;
  if (parsed.value !== undefined) return parsed.value;
  return currentValue === undefined ? undefined : 0;
}
