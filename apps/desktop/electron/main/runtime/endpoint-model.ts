import { modelConfigWithContextPercent, modelConfigWithMagpieLimits } from "@pi-desktop/agent-runtime";
import { ErrorCodes, magpieGateway, modelWireIdsEqual, type ModelBinding } from "@pi-desktop/shared";
import type { Logger } from "../logger";
import type { RuntimeState } from "./context";
import type { RuntimeProvider } from "./provider-catalog";

type Report = { modelId: string; discoveryState?: string; reportedContextWindow?: number };

/** Share the Host snapshot across a single launch, never across edits or switches. */
export function createEndpointModelResolver(state: RuntimeState, logger: Logger) {
  const snapshots = new Map<string, Promise<Report[]>>();
  function reports(provider: RuntimeProvider) {
    const endpoint = { baseUrl: provider.baseUrl ?? "", apiStyle: provider.apiStyle ?? "" };
    const key = JSON.stringify([provider.id, endpoint]);
    let snapshot = snapshots.get(key);
    if (!snapshot) {
      snapshot = (async () => {
        try {
          const result = await state.host?.call<{ models: Report[] }>("providers.listModels", { providerId: provider.id, endpoint });
          return result?.models.filter(row => row.discoveryState === "published" &&
            Number.isSafeInteger(row.reportedContextWindow) && (row.reportedContextWindow ?? 0) > 0) ?? [];
        } catch (error) {
          if ((error as { errorCode?: string } | null)?.errorCode !== ErrorCodes.HOST_UNAVAILABLE) {
            logger.app("provider", "warn", "model discovery cache read failed", { data: String(error) });
          }
          return [];
        }
      })();
      snapshots.set(key, snapshot);
    }
    return snapshot;
  }
  const resolveCeiling = async (provider: RuntimeProvider, modelId: string, config: Parameters<typeof modelConfigWithMagpieLimits>[2], binding?: ModelBinding) => {
    if (provider.authKind === "oauth" || provider.extensionAgentKey) return config;
    if (magpieGateway(provider.name, provider.baseUrl, provider.id)) {
      return modelConfigWithMagpieLimits(provider, modelId, config, binding, async () =>
        (await reports(provider)).find(row => row.modelId === modelId)?.reportedContextWindow);
    }
    if (binding?.contextWindowSource !== "catalog") return config;
    const window = (await reports(provider)).find(row => modelWireIdsEqual(row.modelId, modelId))?.reportedContextWindow;
    return window === undefined ? config : {
      ...config,
      contextWindow: window,
      catalogContextWindow: window,
      limit: { ...config.limit, context: window },
    };
  };
  const resolveEndpointModel = async (...args: Parameters<typeof resolveCeiling>) =>
    modelConfigWithContextPercent(await resolveCeiling(...args), args[3]?.contextWindowPercent);
  return { resolveCeiling, resolveEndpointModel };
}
