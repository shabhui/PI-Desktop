import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { magpieGateway, magpieInputModalities, magpieMedia, magpieModelTransport, resolveApiStyle, type MagpieMedia, type ModelBinding } from "@pi-desktop/shared";
import { normalizeProviderHeaders, providerHeadersDigest } from "./provider-headers.js";
import { configureProviderRequestLimit } from "./provider-request-concurrency.js";
import type { ModelConfig } from "./thinking-level.js";

type MagpieProvider = {
  id?: string;
  name: string;
  baseUrl?: string;
  apiKey?: string;
  apiStyle?: string;
  authKind?: string;
  headers?: Record<string, string>;
};

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as RecordValue : undefined;
const rows = (value: unknown): RecordValue[] =>
  Array.isArray(value) ? value.map(record).filter((item): item is RecordValue => item !== undefined) : [];
const whole = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const positive = (value: unknown): number | undefined => whole(value) || undefined;

const REFRESH_MS = 10_000;
const LAST_GOOD_ROUTE_MS = 60_000;
const MAX_CACHE_ENTRIES = 24;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

type Endpoint = { root: string; modelsUrl: string; key: string; local: boolean };

function magpieEndpoint(provider: MagpieProvider): Endpoint | undefined {
  if (provider.authKind === "oauth") return;
  const gateway = magpieGateway(provider.name, provider.baseUrl, provider.id);
  if (gateway) return { ...gateway, key: provider.authKind === "none" ? "" : provider.apiKey ?? "" };
}

function endpointKey(endpoint: Endpoint): string {
  return createHash("sha256").update(endpoint.root).update("\0").update(endpoint.key).digest("hex");
}

function discoveryKeys(endpoint: Endpoint, headers?: Record<string, string>) {
  const gateway = endpointKey(endpoint);
  const scope = createHash("sha256").update(gateway).update("\0").update(providerHeadersDigest(headers)).digest("hex");
  return { gateway, scope, catalog: scope + ":" + endpoint.modelsUrl };
}

type EndpointRead = { payload?: RecordValue; transient?: boolean };

async function readEndpoint(endpoint: Endpoint, url: string, headers?: Record<string, string>): Promise<EndpointRead> {
  try {
    const response = await fetch(url, {
      headers: endpoint.key ? { ...headers, Authorization: `Bearer ${endpoint.key}` } : headers,
      redirect: "error",
      signal: AbortSignal.timeout(1_200),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return { transient: response.status === 408 || response.status === 429 || response.status >= 500 };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return { payload: record(JSON.parse(Buffer.concat(chunks, size).toString("utf8"))) };
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return {};
      }
      chunks.push(value);
    }
  } catch (error) {
    return { transient: !(error instanceof SyntaxError) };
  }
}

function cached<T>(cache: Map<string, { until: number; value: Promise<T> }>, key: string, load: (previous?: Promise<T>) => Promise<T>): Promise<T> {
  const now = Date.now();
  const previous = cache.get(key);
  if (previous && previous.until > now) return previous.value;
  cache.delete(key);
  if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  const value = load(previous?.value);
  cache.set(key, { ...previous, until: now + REFRESH_MS, value });
  return value;
}

type ConfiguredProvider = {
  ceiling?: number;
  maxAccounts?: number;
  accountLimits?: RecordValue;
  contexts?: RecordValue;
  models?: Set<string>;
  members?: string[];
  output?: number;
  api?: string;
};

function configuredApi(provider: RecordValue): string | undefined {
  const protocols = ["chat", "responses", "anthropic", "gemini"].filter((key) => {
    const value = provider[key];
    return typeof value === "string" && /^https?:\/\//i.test(value.trim());
  });
  // A multi-protocol provider needs the gateway's per-model ordering.
  if (protocols.length !== 1) return;
  switch (protocols[0]) {
    case "chat": return "openai-completions";
    case "responses": return "openai-responses";
    case "anthropic": return "anthropic-messages";
    case "gemini": return "google-generative-ai";
  }
}

function localProvidersPath(): string {
  const configHome = process.env.XDG_CONFIG_HOME;
  return join(configHome && isAbsolute(configHome) ? configHome : join(homedir(), ".config"), "magpie", "providers.json");
}

async function readLocalLimits(): Promise<Map<string, ConfiguredProvider>> {
  const limits = new Map<string, ConfiguredProvider>();
  try {
    const file = await open(localProvidersPath(), "r");
    try {
      const { size } = await file.stat();
      if (size > MAX_CONFIG_BYTES) return limits;
      const { buffer, bytesRead } = await file.read(Buffer.alloc(size), 0, size, 0);
      const config = record(JSON.parse(buffer.toString("utf8", 0, bytesRead).replace(/^\uFEFF/, "")));
      const strings = (value: unknown) => Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string" && !!item) : [];
      // Keep only limit tables and protocol names. Never copy upstream URLs or keys.
      for (const provider of rows(config?.providers)) {
        if (typeof provider.id !== "string") continue;
        limits.set(provider.id, {
          ceiling: whole(provider.maxConcurrency),
          maxAccounts: whole(provider.maxAccounts),
          accountLimits: record(provider.accountConcurrency),
          contexts: record(provider.contexts),
          models: new Set(strings(provider.models)),
          api: configuredApi(provider),
        });
      }
      for (const group of rows(config?.groups)) {
        if (typeof group.id !== "string" || !group.id) continue;
        limits.set(`group/${group.id}`, {
          contexts: { "*": positive(group.context) }, output: positive(group.output), members: strings(group.members),
        });
      }
    } finally {
      await file.close();
    }
  } catch {
    // Portable and remote instances may have no config in the standard directory.
  }
  return limits;
}

type StatusSample<Data> = { value: Data; validUntil: number };
type Status = {
  keyLimit?: StatusSample<number | undefined>;
  lanes?: StatusSample<RecordValue | undefined>;
  accounts?: StatusSample<RecordValue[]>;
  settings: Map<string, ConfiguredProvider>;
};
const statusCache = new Map<string, {
  until: number;
  value: Promise<Status>;
  report?: StatusSample<number | undefined> & { gateway: string };
}>();

function currentSample<Data>(sample?: StatusSample<Data>): StatusSample<Data> | undefined {
  return sample && sample.validUntil > Date.now() ? sample : undefined;
}

function statusSample<Data>(reply: EndpointRead, value: Data, previous?: StatusSample<Data>): StatusSample<Data> | undefined {
  if (reply.transient) return currentSample(previous);
  return reply.payload ? { value, validUntil: Date.now() + LAST_GOOD_ROUTE_MS } : undefined;
}

function sharedKeyLimit(gateway: string): number | undefined {
  let latest = Date.now();
  let limit: number | undefined;
  for (const { report } of statusCache.values()) {
    if (report?.gateway !== gateway || report.validUntil <= latest) continue;
    latest = report.validUntil;
    limit = report.value;
  }
  return limit;
}

async function readStatus(endpoint: Endpoint, headers?: Record<string, string>, previous?: Promise<Status>): Promise<Status> {
  const replies = await Promise.all([
    readEndpoint(endpoint, `${endpoint.root}/v1/magpie/limit`, headers),
    readEndpoint(endpoint, `${endpoint.root}/v1/magpie/concurrency`, headers),
    readEndpoint(endpoint, `${endpoint.root}/v1/magpie/accounts`, headers),
  ]);
  const [key, concurrency, accounts] = replies;
  const interrupted = replies.some(reply => reply.transient) && replies.every(reply => reply.transient || reply.payload);
  const fallback = interrupted ? await previous : undefined;
  const keyCaps = [positive(key.payload?.maxConcurrency), positive(key.payload?.issuerMaxConcurrency)]
    .filter((limit): limit is number => limit !== undefined);
  const listed = statusSample(accounts, rows(accounts.payload?.data), fallback?.accounts);
  const lanes = concurrency.payload?.object === "concurrency" ? record(concurrency.payload.data) : undefined;
  return {
    keyLimit: statusSample(key, keyCaps.length ? Math.min(...keyCaps) : undefined, fallback?.keyLimit),
    lanes: statusSample(concurrency, lanes, fallback?.lanes),
    accounts: listed,
    settings: endpoint.local && (accounts.payload?.object === "list" || (accounts.transient && listed?.value.length))
      ? await readLocalLimits() : new Map(),
  };
}

function routeLimit(status: Status, modelId: string, pin?: string): { scope: string; limit?: number } | undefined {
  const sep = modelId.indexOf("/");
  if (sep < 1) return;
  const provider = modelId.slice(0, sep);
  if (["group", "auto", "any"].includes(provider)) return;
  const config = status.settings.get(provider);
  const lanes = currentSample(status.lanes)?.value;
  const matches = currentSample(status.accounts)?.value.filter((account) => account.provider === provider &&
    (pin ? account.pin === pin : account.on === true));
  if (!matches?.length) return;
  const caps = matches.map((account) => {
    const signedIn = account.kind === "account";
    const ref = signedIn ? account.user : account.id;
    if (typeof ref !== "string" || !ref) return undefined;
    const accountKey = ref.toLowerCase();
    const configured = whole(config?.accountLimits?.[accountKey]) ?? config?.ceiling;
    const lane = `${provider}${signedIn ? "@" : "#"}${accountKey}`;
    return configured ?? whole(record(lanes?.[lane])?.limit);
  });
  const ordered = caps.filter((cap): cap is number => cap !== undefined && cap > 0).sort((a, b) => b - a);
  if (ordered.length !== caps.length) return { scope: provider };
  const limit = ordered.slice(0, pin ? 1 : config?.maxAccounts || ordered.length).reduce((sum, cap) => sum + cap, 0);
  return { scope: provider, limit };
}

/** Limits are separate from the user's PI account limit and never modify provider rows. */
export function magpieRequestGates(provider: MagpieProvider): ((modelId: string) => Promise<readonly string[]>) | undefined {
  const endpoint = magpieEndpoint(provider);
  if (!endpoint) return;
  const headers = normalizeProviderHeaders(provider.headers);
  const keys = discoveryKeys(endpoint, headers);
  const pin = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === "x-magpie-account")?.[1];
  return async (modelId) => {
    const pending = cached(statusCache, keys.scope, previous => readStatus(endpoint, headers, previous));
    const status = await pending;
    const entry = statusCache.get(keys.scope);
    if (entry?.value === pending) entry.report = status.keyLimit && { gateway: keys.gateway, ...status.keyLimit };
    const gateway = `magpie:key:${keys.gateway}`;
    configureProviderRequestLimit(gateway, sharedKeyLimit(keys.gateway));
    const route = routeLimit(status, modelId, pin);
    if (!route) return [gateway];
    const lane = `magpie:route:${keys.scope}:${route.scope}`;
    configureProviderRequestLimit(lane, route.limit);
    return [lane, gateway];
  };
}

type ModelLimits = { contextWindow?: number; maxTokens?: number; api?: string; media?: MagpieMedia; reported?: number };
type Capacity = Pick<ModelLimits, "contextWindow" | "maxTokens">;

function smaller(left?: number, right?: number): number | undefined {
  return left === undefined ? right : right === undefined ? left : Math.min(left, right);
}

// A route never inherits another route's API. For a pool, only a provider
// serving this exact model can constrain the shared context budget.
function capacityResolver(settings: Map<string, ConfiguredProvider>, listed: ReadonlySet<string>) {
  const direct = (row: ConfiguredProvider | undefined, model: string) =>
    positive(row?.contexts?.[model]) ?? positive(row?.contexts?.["*"]);
  const automatic = new Map<string, number | undefined>();
  function routeWindow(id: string): number | undefined {
    const slash = id.indexOf("/");
    if (slash < 1) return;
    const route = id.slice(0, slash), model = id.slice(slash + 1);
    if (route === "group") return positive(settings.get(id)?.contexts?.["*"]);
    if (route !== "auto" && route !== "any") return direct(settings.get(route), model);
    if (automatic.has(model)) return automatic.get(model);
    let cap: number | undefined;
    for (const [source, row] of settings) {
      if (row.members || !(row.models?.has(model) || listed.has(`${source}/${model}`) || positive(row.contexts?.[model]))) continue;
      cap = smaller(cap, direct(row, model));
    }
    automatic.set(model, cap);
    return cap;
  }
  return (id: string, reported?: Capacity): Capacity => {
    const group = id.startsWith("group/") ? settings.get(id) : undefined;
    let window = routeWindow(id);
    if (group?.members && !window) {
      for (const member of group.members) window = smaller(window, routeWindow(member));
    }
    return {
      contextWindow: smaller(window, positive(reported?.contextWindow)),
      maxTokens: smaller(group?.output, positive(reported?.maxTokens)),
    };
  };
}

/** A single bounded local read for the entire picker. No local settings leave Main. */
export async function magpieCapacityResolver(local: boolean, listed: ReadonlySet<string>) {
  return capacityResolver(local ? await readLocalLimits() : new Map(), listed);
}

type RouteCatalog = {
  models: Map<string, ModelLimits>;
  capacity: ReturnType<typeof capacityResolver>;
  hasSettings: boolean;
  validUntil: number;
};
const modelCache = new Map<string, { until: number; value: Promise<RouteCatalog> }>();

export function invalidateMagpieCatalog(provider: MagpieProvider): void {
  const endpoint = magpieEndpoint(provider);
  if (!endpoint) return;
  const keys = discoveryKeys(endpoint, provider.headers);
  modelCache.delete(keys.catalog);
  statusCache.delete(keys.scope);
}

async function magpieModelLimits(provider: MagpieProvider, modelId: string, cachedWindow?: () => Promise<number | undefined>): Promise<ModelLimits | undefined> {
  const endpoint = magpieEndpoint(provider);
  if (!endpoint) return undefined;
  const headers = normalizeProviderHeaders(provider.headers);
  const keys = discoveryKeys(endpoint, headers);
  const catalog = await cached(modelCache, keys.catalog, async previous => {
    const [{ payload, transient }, settings] = await Promise.all([
      readEndpoint(endpoint, endpoint.modelsUrl, headers),
      endpoint.local ? readLocalLimits() : Promise.resolve(new Map<string, ConfiguredProvider>()),
    ]);
    if (transient && previous) {
      const last = await previous;
      if (last.validUntil > Date.now() && last.models.size) {
        return { ...last, capacity: capacityResolver(settings, new Set(last.models.keys())), hasSettings: settings.size > 0 };
      }
    }
    const limits = new Map<string, ModelLimits>();
    const models = rows(payload?.data ?? payload?.models);
    const labelled = models.some(model => typeof model.magpie_label === "string");
    const listed = new Set(models.flatMap(model => typeof model.id === "string" ? [model.id] : []));
    const capacity = capacityResolver(settings, listed);
    for (const model of models) {
      if (typeof model.id !== "string" || !model.id || limits.has(model.id)) continue;
      const slash = model.id.indexOf("/");
      const route = model.id.slice(0, slash);
      const local = labelled && slash > 0 && !["auto", "any", "group"].includes(route) ? settings.get(route) : undefined;
      // Shared catalogs can omit routing metadata. Let Magpie translate via
      // its standard chat endpoint in that case, including for routing groups.
      const hasEndpoints = Array.isArray(model.native_endpoints) && model.native_endpoints.length > 0;
      const api = magpieModelTransport(model)?.api ?? (hasEndpoints ? undefined : local?.api ?? "openai-completions");
      const reported = positive(model.context_window) ?? positive(model.context_length) ?? positive(model.max_input_tokens)
        ?? positive(model.inputTokenLimit) ?? positive(model.contextWindow);
      limits.set(model.id, {
        api, reported, media: magpieMedia(model, resolveApiStyle(api)),
        contextWindow: reported,
        maxTokens: positive(model.max_output_tokens) ?? positive(model.max_tokens) ?? positive(model.outputTokenLimit) ?? positive(model.maxTokens),
      });
    }
    return { models: limits, capacity, hasSettings: settings.size > 0, validUntil: Date.now() + LAST_GOOD_ROUTE_MS };
  });
  const listed = catalog.validUntil > Date.now() ? catalog.models.get(modelId) : undefined;
  if (listed?.reported) return { ...listed, ...catalog.capacity(modelId, listed) };
  // On a partial or offline list, never use a different route or catalog enrichment as a report.
  const previous = positive(await cachedWindow?.());
  if (listed) return { ...listed, ...catalog.capacity(modelId, { ...listed, contextWindow: previous }) };
  if (catalog.models.size && /^(auto|any)\//.test(modelId)) return;
  if (!catalog.hasSettings && !previous) return;
  return catalog.capacity(modelId, { contextWindow: previous });
}

export async function modelConfigWithMagpieLimits(
  provider: MagpieProvider,
  modelId: string,
  config: ModelConfig,
  binding?: Pick<ModelBinding, "contextWindowSource" | "maxTokensSource" | "supportsImages" | "supportsVideo">,
  cachedWindow?: () => Promise<number | undefined>,
): Promise<ModelConfig> {
  const limits = await magpieModelLimits(provider, modelId, cachedWindow);
  if (!limits) return config;
  // Stored values (including older manual pins) are fallbacks, field by field.
  const { contextWindow: window, maxTokens: output, api } = limits;
  const apiStyle = resolveApiStyle(api);
  if (!apiStyle && window === undefined && output === undefined) return config;
  const input = apiStyle && limits.media
    ? magpieInputModalities(config.modalities?.input ?? config.input, limits.media, binding)
    : undefined;
  return {
    ...config,
    ...(apiStyle ? { api, magpieTransport: { modelId, apiStyle, audioInput: limits.media?.audio } } : {}),
    ...(input ? {
      modalities: { input, output: config.modalities?.output ?? ["text"] },
      input: input.filter((kind): kind is "text" | "image" => kind === "text" || kind === "image"),
    } : {}),
    ...(window === undefined ? {} : { contextWindow: window, catalogContextWindow: window }),
    ...(output === undefined ? {} : { maxTokens: output }),
    limit: {
      ...config.limit,
      context: window ?? config.limit?.context ?? config.contextWindow,
      ...(window === undefined ? {} : { input: config.source === "generic" ? window : smaller(window, config.limit?.input) }),
      output: output ?? config.maxTokens,
    },
  };
}
