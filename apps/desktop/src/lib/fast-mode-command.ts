import i18n from "i18next";
import { fastModeBillingOn, magpieGateway, type ModelInfo, type ProviderPublic } from "@pi-desktop/shared";
import { useAppStore } from "../stores/app-store";
import { sameComposerModelId } from "./composer-models";
import { isRemoteSession } from "./remote-session-safety";
import { inheritedSessionModelBinding } from "./session-model";

/**
 * The `/fast` builtin (ADR 0334): a per-session switch for OpenAI's priority
 * service tier. Model settings decide which models may use it.
 */

type FastModeProvider = Pick<ProviderPublic, "id" | "name" | "baseUrl" | "authKind" | "apiStyle" | "models"> | undefined | null;

function isMagpie(provider: NonNullable<FastModeProvider>) {
  return provider.authKind !== "oauth" && !!magpieGateway(provider.name, provider.baseUrl, provider.id);
}

function modelStyle(provider: FastModeProvider, modelId?: string, catalog?: readonly ModelInfo[]) {
  if (!provider || !isMagpie(provider)) return provider?.apiStyle;
  const model = catalog?.find(row => row.providerId === provider.id && row.modelId === modelId);
  return model?.discoveryState !== "unlisted" ? model?.magpieApiStyle : undefined;
}

function fastModeAllowed(provider: FastModeProvider, modelId: string | undefined): boolean {
  return !!modelId && provider?.models.some(
    (binding) => sameComposerModelId(binding.id, modelId) && binding.fastModeAllowed === true,
  ) === true;
}

/** Whether the Composer should mark the selected model as running in Fast mode. */
export function sessionFastModeActive(
  provider: FastModeProvider,
  modelId: string | undefined,
  target: { fastMode?: boolean } | null | undefined,
  catalog?: readonly ModelInfo[],
): boolean {
  return target?.fastMode === true && !!fastModeBillingOn(modelStyle(provider, modelId, catalog)) &&
    fastModeAllowed(provider, modelId);
}

export async function toggleSessionFastMode(): Promise<void> {
  const store = useAppStore.getState();
  const activeSession = store.sessions.find((session) => session.id === store.activeSessionId);
  if (store.activeSessionId && !activeSession) return;
  if (activeSession && isRemoteSession(activeSession)) {
    store.showToast(i18n.t("chat.fastModeRemote"), { variant: "warning" });
    return;
  }
  const target = activeSession ?? store.draftConfiguration;
  const enabled = target?.fastMode !== true;
  const selectionFor = (state: typeof store) => inheritedSessionModelBinding({
    draft: target,
    settings: state.settings,
    providers: state.providers,
    recentModels: state.recentModels,
    discovered: state.providers.flatMap((candidate) => state.providerModels[candidate.id] ?? []),
  });
  const selected = selectionFor(store);
  const provider = store.providers.find((candidate) => candidate.id === selected.providerId);
  let style = modelStyle(provider, selected.modelId, provider && store.providerModels[provider.id]);
  if (!style && provider && isMagpie(provider) && fastModeAllowed(provider, selected.modelId)) {
    // On cold start the Host cache contains model IDs without live protocol hints.
    await store.loadProviderModels(provider.id);
    const current = useAppStore.getState();
    const currentTarget = current.activeSessionId
      ? current.sessions.find(session => session.id === current.activeSessionId) : current.draftConfiguration;
    if (current.activeSessionId !== store.activeSessionId || currentTarget !== target || !current.providers.includes(provider)) return;
    const latest = selectionFor(current);
    if (latest.providerId !== provider.id || latest.modelId !== selected.modelId) return;
    style = modelStyle(provider, selected.modelId, current.providerModels[provider.id]);
  }
  const billing = fastModeBillingOn(style);
  // Without a configured model the switch does nothing, so `/fast` only
  // points to the setting; a stale stored switch stays inert at launch.
  if (!billing) {
    store.showToast(i18n.t("chat.fastModeUnsupported"), { variant: "warning" });
    return;
  }
  if (!fastModeAllowed(provider, selected.modelId)) {
    store.showToast(i18n.t("chat.fastModeNotAllowed"), { variant: "warning" });
    return;
  }

  if (activeSession) {
    await store.configureActiveSession({
      mode: activeSession.mode,
      providerId: activeSession.providerId,
      modelId: activeSession.modelId,
      thinkingLevel: activeSession.thinkingLevel,
      fastMode: enabled,
    });
    // A pending plan review or a read-only session leaves the switch as is.
    const after = useAppStore.getState().sessions.find((session) => session.id === activeSession.id);
    if ((after?.fastMode === true) !== enabled) return;
  } else {
    useAppStore.setState((state) => ({
      draftConfiguration: { ...state.draftConfiguration, fastMode: enabled },
    }));
  }
  const message = !enabled ? "chat.fastModeOff" : billing === "usage" ? "chat.fastModeOnUsage" : "chat.fastModeOn";
  store.showToast(i18n.t(message), { variant: "info" });
}
