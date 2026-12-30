/**
 * Measured Chat usage normalization adapted from alanbulan's MagPie compatibility
 * lib/usage.mjs at f23606053e5ff57348e4f6556e9aadd5757f039f (MIT).
 * Copyright (c) 2026 alanbulan.
 * See personal-edition/third-party/magpie-casa-gemini-compat.LICENSE.
 * No prefix estimator or billing calibration is used here.
 */
import { object, type JsonObject } from "./hajimi-gemini-json.js";

function count(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Hajimi Gemini returned invalid ${name} token usage.`);
  }
  return value;
}

/** Preserve the upstream fields/cost evidence; only bridge measured aliases. */
export function hajimiUsage(value: unknown): JsonObject | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = object(value);
  if (!raw) throw new Error("Hajimi Gemini returned invalid usage.");
  const prompt = count(raw.prompt_tokens, "prompt");
  const output = count(raw.completion_tokens ?? 0, "completion");
  const promptDetails = object(raw.prompt_tokens_details);
  const completionDetails = object(raw.completion_tokens_details);
  const rawReasoning = completionDetails?.reasoning_tokens ?? raw.reasoning_tokens;
  const reasoning = count(rawReasoning ?? 0, "reasoning");
  if (reasoning > output) throw new Error("Hajimi Gemini reasoning token usage exceeds inclusive output.");
  if (raw.total_tokens !== undefined) count(raw.total_tokens, "total");

  // Validate even unused aliases, then prefer the first positive measurement;
  // a nested zero must not mask a positive gateway alias. Missing stays missing.
  const aliases = [promptDetails?.cached_tokens, raw.prompt_cache_hit_tokens, raw.cached_tokens, raw.num_cached_tokens]
    .map(value => value === undefined ? undefined : count(value, "cached"));
  const cached = aliases.find(value => value !== undefined && value > 0) ?? aliases.find(value => value !== undefined);
  const write = count(promptDetails?.cache_write_tokens ?? 0, "cache-write");
  if ((cached ?? 0) + write > prompt) throw new Error("Hajimi Gemini cache token usage exceeds inclusive prompt.");

  // Chat input/output totals already include cache/reasoning. The SDK subtracts
  // measured reads/writes and applies the selected model's existing cost rules.
  return {
    ...raw,
    ...(cached !== undefined ? { prompt_tokens_details: { ...promptDetails, cached_tokens: cached } } : {}),
    ...(rawReasoning !== undefined ? { completion_tokens_details: { ...completionDetails, reasoning_tokens: reasoning } } : {}),
  };
}
