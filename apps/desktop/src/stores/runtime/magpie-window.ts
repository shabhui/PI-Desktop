import { magpieGateway, type MagpieWindow, type ModelInfo } from "@pi-desktop/shared";
import type { AppState } from "../app-state";

/** Patch only the resolved route; neither saved pins nor other sessions' selections change. */
export function resolvedWindowPatch(
  state: Pick<AppState, "providers" | "providerModels">,
  window?: MagpieWindow,
): Partial<Pick<AppState, "providerModels">> {
  if (!window) return {};
  const { providerId, modelId, contextWindow, providerUpdatedAt, observedAt } = window;
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0 || !Number.isSafeInteger(observedAt)) return {};
  const provider = state.providers.find(row => row.id === providerId);
  if (!provider || provider.updatedAt !== providerUpdatedAt || provider.authKind === "oauth" ||
      !magpieGateway(provider.name, provider.baseUrl, providerId)) return {};
  const models = state.providerModels[providerId] ?? [];
  const index = models.findIndex(row => row.modelId === modelId);
  const prior = models[index];
  if (prior?.magpieWindowObservedAt !== undefined && prior.magpieWindowObservedAt >= observedAt) return {};
  if (!prior && !provider.models?.some(row => row.id === modelId)) return {};
  const next: ModelInfo = {
    ...(prior ?? { providerId, modelId, displayName: modelId, source: "user", capabilities: [] }),
    contextWindow, magpieContextWindow: contextWindow, magpieWindowObservedAt: observedAt,
    limit: { ...prior?.limit, context: contextWindow },
  };
  const updated = models.slice();
  updated[index < 0 ? updated.length : index] = next;
  return { providerModels: { ...state.providerModels, [providerId]: updated } };
}
