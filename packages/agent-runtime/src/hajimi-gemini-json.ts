/**
 * Schema canonicalization adapted from MagPie lib/util.mjs and lib/prefix.mjs,
 * f23606053e5ff57348e4f6556e9aadd5757f039f (MIT), copyright (c) 2026 alanbulan.
 * See personal-edition/third-party/magpie-casa-gemini-compat.LICENSE.
 * Never sort conversations.
 */
export type JsonObject = Record<string, unknown>;

export function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject : undefined;
}

/** Object keys are sorted recursively; array positions remain meaningful. */
export function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  const record = object(value);
  return record ? Object.fromEntries(Object.keys(record).sort().map(key => [key, sorted(record[key])])) : value;
}

/** Lowercase Gemini type enums without rewriting literal schema data. */
export function normalizedSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizedSchema);
  const record = object(value);
  if (!record) return value;
  return sorted(Object.fromEntries(Object.entries(record).map(([key, child]) => [key,
    ["const", "enum", "default", "examples"].includes(key) ? child
      : key === "type" && typeof child === "string" ? child.toLowerCase() : normalizedSchema(child),
  ])));
}
