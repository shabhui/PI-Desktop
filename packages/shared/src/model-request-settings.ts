import { THINKING_LEVELS } from "./types/models.js";
import type { AppSettings, CompactionThinkingLevel } from "./types/settings.js";

export type ModelRequestSettings = Pick<AppSettings, "compactionThinkingLevel" | "streamIdleTimeoutSeconds">;
export const DEFAULT_STREAM_IDLE_SECONDS = 180;
export const MIN_STREAM_IDLE_SECONDS = 30;
export const MAX_STREAM_IDLE_SECONDS = 3_600;

export function isStreamIdleTimeoutSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) &&
    (value === 0 || (value >= MIN_STREAM_IDLE_SECONDS && value <= MAX_STREAM_IDLE_SECONDS));
}

export function isCompactionThinkingLevel(value: unknown): value is CompactionThinkingLevel {
  return value === "auto" || THINKING_LEVELS.some(level => level === value);
}

export function normalizeModelRequestSettings(settings: unknown): ModelRequestSettings {
  const { compactionThinkingLevel, streamIdleTimeoutSeconds } = (settings ?? {}) as ModelRequestSettings;
  return {
    compactionThinkingLevel: isCompactionThinkingLevel(compactionThinkingLevel) ? compactionThinkingLevel : "auto",
    streamIdleTimeoutSeconds: isStreamIdleTimeoutSeconds(streamIdleTimeoutSeconds) ? streamIdleTimeoutSeconds : undefined,
  };
}

export function validateModelRequestSettings(settings: object): void {
  if ("compactionThinkingLevel" in settings && !isCompactionThinkingLevel(settings.compactionThinkingLevel)) {
    throw Object.assign(new Error("compactionThinkingLevel is invalid"), { errorCode: "INVALID_PARAMS" });
  }
  if ("streamIdleTimeoutSeconds" in settings && settings.streamIdleTimeoutSeconds !== undefined &&
      !isStreamIdleTimeoutSeconds(settings.streamIdleTimeoutSeconds)) {
    throw Object.assign(new Error("streamIdleTimeoutSeconds is invalid"), { errorCode: "INVALID_PARAMS" });
  }
}
