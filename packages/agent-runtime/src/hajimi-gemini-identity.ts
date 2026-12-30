/**
 * Explicit-session fingerprint adapted from MagPie prefix.fingerprint/finalBody,
 * f23606053e5ff57348e4f6556e9aadd5757f039f (MIT), copyright (c) 2026 alanbulan.
 * See personal-edition/third-party/magpie-casa-gemini-compat.LICENSE.
 */
import { createHash } from "node:crypto";
import type { Model } from "@earendil-works/pi-ai";

/** Hash only non-secret routing/session identity, never credentials or prompts. */
export function hajimiUser(accountId: string, model: Model<string>, sessionId: string | undefined): string | undefined {
  const session = sessionId?.trim();
  if (!session) return undefined;
  const endpoint = new URL(model.baseUrl);
  endpoint.username = "";
  endpoint.password = "";
  endpoint.search = "";
  endpoint.hash = "";
  const channelScope = [accountId, model.api, endpoint.toString().replace(/\/+$/, "")];
  return createHash("sha256").update(JSON.stringify([channelScope, model.id, ["explicit", session]])).digest("hex");
}
