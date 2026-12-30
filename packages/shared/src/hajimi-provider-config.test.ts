import { describe, expect, it } from "vitest";
import { API_STYLES, apiStyleForAdapter, normalizeApiStyle } from "./model-catalog.js";
import {
  draftMatchesExisting,
  parseOpenCodeModelConfig,
  parsePiModelConfig,
  providerCreateInputFromDraft,
  publicModelConfigCandidate,
  resolveApiStyle,
} from "./model-config-import.js";
import { discoveryProbeUrl, inferEndpointProfile } from "./provider-endpoint.js";
import { isSyncableProvider, parseProviderImportPayload } from "./provider-sync.js";
import type { ProviderPublic } from "./types/providers.js";

const baseUrl = "https://hajimi.example/relay/v1";
const apiStyle = "hajimi_gemini" as const;
const modelId = "gemini-fixture";

function importedDraft(field: string, style: string = apiStyle) {
  return parsePiModelConfig({ providers: { relay: {
    baseUrl, [field]: style, apiKey: "fixture-key", models: [{ id: modelId }],
  } } })[0]!;
}

describe("explicit Hajimi Gemini provider configuration", () => {
  it("adds an independent catalog style without changing existing transports or defaults", () => {
    expect(API_STYLES).toContain(apiStyle);
    expect(normalizeApiStyle(apiStyle)).toBe(apiStyle);
    for (const style of [
      "chat_completions", "responses", "anthropic_messages", "google_generative_ai",
      "openai_codex_responses", "pi_messages", "opencode_go",
    ]) expect(normalizeApiStyle(style)).toBe(style);
    expect(normalizeApiStyle(undefined)).toBe("chat_completions");
    expect(normalizeApiStyle("unknown")).toBe("chat_completions");
    expect(apiStyleForAdapter("@ai-sdk/google")).toBe("google_generative_ai");
    expect(apiStyleForAdapter("hajimi-gemini")).toBe("chat_completions");
  });

  it.each(["api", "apiStyle", "type"])("keeps an explicit Pi %s through preview and provider creation", (field) => {
    const draft = importedDraft(field);
    expect(draft.apiStyle).toBe(apiStyle);
    expect(publicModelConfigCandidate(draft).apiStyle).toBe(apiStyle);
    expect(providerCreateInputFromDraft(draft)).toMatchObject({ baseUrl, apiStyle });
    expect(draftMatchesExisting(draft, [{ baseUrl, apiStyle: "chat_completions", secretValue: "fixture-key" }])).toBe(false);
    expect(draftMatchesExisting(draft, [{ baseUrl, apiStyle, secretValue: "fixture-key" }])).toBe(true);
  });

  it("recognizes explicit spelling aliases, including OpenCode imports", () => {
    expect(resolveApiStyle("hajimi_gemini")).toBe(apiStyle);
    expect(resolveApiStyle("hajimi-gemini")).toBe(apiStyle);
    const drafts = parseOpenCodeModelConfig({ provider: { relay: {
      apiStyle, npm: "@ai-sdk/google", options: { baseURL: baseUrl },
      models: { [modelId]: {} },
    } } });
    expect(drafts[0]?.apiStyle).toBe(apiStyle);
  });

  it("never opts in from a hostname, model id, or Google adapter", () => {
    const draft = parsePiModelConfig({ providers: { hajimi: {
      baseUrl: "https://apikey.casa/v1", models: [{ id: modelId }],
    } } })[0]!;
    expect(draft.apiStyle).toBe("chat_completions");
    expect(inferEndpointProfile({ baseUrl: "https://apikey.casa/v1" })?.apiStyle).toBe("chat_completions");
  });

  it("preserves the independent style across the strict provider-sync JSON boundary", () => {
    const input = { ...providerCreateInputFromDraft(importedDraft("apiStyle")), apiStyle };
    const document = { version: 1, providers: [{ sourceId: "relay", input }] };
    const parsed = parseProviderImportPayload(JSON.parse(JSON.stringify(document)));
    expect(parsed.providers[0]?.input.apiStyle).toBe(apiStyle);
    const provider: ProviderPublic = {
      ...input, id: "relay", name: "Relay", vendorKey: "custom",
      type: "openai_compatible", protocol: "openai_compatible",
      authKind: "api_key_and_base_url", models: input.models!, enabled: true,
      hasSecret: true, hasOauth: false, supportsReasoning: false,
      supportedThinkingLevels: [], createdAt: "1", updatedAt: "1",
    };
    expect(isSyncableProvider(provider)).toBe(true);
    expect(isSyncableProvider({ ...provider, authKind: "oauth" })).toBe(false);
    expect(isSyncableProvider({ ...provider, apiStyle: "openai_codex_responses" })).toBe(false);
    expect(() => parseProviderImportPayload({ ...document, providers: [{
      sourceId: "relay", input: { ...input, apiStyle: "unknown" },
    }] })).toThrow("Invalid provider import payload");
  });

  it.each(["/chat/completions/", "/models/"])("strips pasted %s without losing the explicitly selected style", (suffix) => {
    const profile = inferEndpointProfile({ baseUrl: baseUrl + suffix, apiStyle, explicitApiStyle: true });
    expect(profile).toMatchObject({ effectiveBaseUrl: baseUrl, apiStyle, discoveryStyle: "openai_models" });
    expect(profile?.evidence.at(-1)).toMatchObject({ type: "explicit", detail: apiStyle });
    expect(profile?.candidates[0]).toMatchObject({ baseUrl, apiStyleHint: apiStyle, discoveryStyle: "openai_models" });
    expect(discoveryProbeUrl(profile!.candidates[0]!.baseUrl, profile!.candidates[0]!.discoveryStyle)).toBe(`${baseUrl}/models`);
  });

  it("keeps incompatible operation paths rather than silently retargeting the row", () => {
    for (const suffix of ["/responses", "/messages"]) {
      const profile = inferEndpointProfile({ baseUrl: baseUrl + suffix, apiStyle, explicitApiStyle: true });
      expect(profile?.effectiveBaseUrl).toBe(baseUrl + suffix);
      expect(profile?.apiStyle).toBe(apiStyle);
    }
  });

  it("retains Hajimi generation hints and Bearer discovery on every same-origin candidate", () => {
    for (const url of ["https://hajimi.example", "https://api.anthropic.com"]) {
      const profile = inferEndpointProfile({ baseUrl: url, apiStyle, explicitApiStyle: true });
      expect(profile?.apiStyle).toBe(apiStyle);
      expect(profile?.candidates.length).toBeGreaterThan(0);
      for (const candidate of profile!.candidates) {
        expect(candidate.apiStyleHint).toBe(apiStyle);
        expect(candidate.discoveryStyle).toBe("openai_models");
        expect(new URL(candidate.baseUrl).origin).toBe(new URL(url).origin);
      }
    }
  });
});
