import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
  type ProviderStreams,
} from "@earendil-works/pi-ai";

type QueuedRequest = {
  signal?: AbortSignal;
  settled: boolean;
  resolve: (release: (() => void) | undefined) => void;
  onAbort?: () => void;
};

type ProviderGate = {
  active: number;
  limit: number | undefined;
  updatedAt?: string;
  queue: QueuedRequest[];
};

const providerGates = new Map<string, ProviderGate>();

function gateFor(providerId: string): ProviderGate {
  let gate = providerGates.get(providerId);
  if (!gate) {
    gate = { active: 0, limit: undefined, queue: [] };
    providerGates.set(providerId, gate);
  }
  return gate;
}

function compareVersion(left: string, right: string): number {
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) return leftTime - rightTime;
  return left.localeCompare(right);
}

function drain(gate: ProviderGate): void {
  while (gate.queue.length > 0 && (gate.limit === undefined || gate.active < gate.limit)) {
    const request = gate.queue.shift()!;
    if (request.settled) continue;
    request.settled = true;
    if (request.onAbort) request.signal?.removeEventListener("abort", request.onAbort);
    gate.active += 1;
    let released = false;
    request.resolve(() => {
      if (released) return;
      released = true;
      gate.active = Math.max(0, gate.active - 1);
      drain(gate);
    });
  }
}

/** Apply a provider row's latest persisted request limit to every registry in this process. */
export function configureProviderRequestLimit(
  providerId: string,
  limit: number | undefined,
  updatedAt?: string,
): void {
  const gate = gateFor(providerId);
  if (updatedAt && gate.updatedAt && compareVersion(updatedAt, gate.updatedAt) < 0) return;
  if (!updatedAt && gate.updatedAt) return;

  gate.limit = Number.isInteger(limit) && limit! > 0 ? limit : undefined;
  if (updatedAt) gate.updatedAt = updatedAt;
  drain(gate);
}

function acquire(providerId: string, signal?: AbortSignal): Promise<(() => void) | undefined> {
  const gate = gateFor(providerId);
  if (signal?.aborted) return Promise.resolve(undefined);

  return new Promise((resolve) => {
    const request: QueuedRequest = { signal, settled: false, resolve };
    if (signal) {
      request.onAbort = () => {
        if (request.settled) return;
        request.settled = true;
        const index = gate.queue.indexOf(request);
        if (index >= 0) gate.queue.splice(index, 1);
        resolve(undefined);
      };
      signal.addEventListener("abort", request.onAbort, { once: true });
    }
    gate.queue.push(request);
    drain(gate);
  });
}

type ExtraRequestGates = (modelId: string) => Promise<readonly string[]>;

async function acquireProviderGates(
  providerId: string,
  modelId: string,
  extraGates: ExtraRequestGates,
  signal?: AbortSignal,
): Promise<(() => void) | undefined> {
  if (signal?.aborted) return;
  const additional = await extraGates(modelId).catch(() => []);
  const releases: (() => void)[] = [];
  const releaseAll = () => { for (const release of releases.reverse()) release(); };
  for (const id of [...additional, providerId]) {
    const release = await acquire(id, signal);
    if (!release) {
      releaseAll();
      return;
    }
    releases.push(release);
  }
  return releaseAll;
}

function resultMessage(
  model: Model<string>,
  stopReason: "aborted" | "error",
  errorMessage: string,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  } as AssistantMessage;
}

function errorEvent(model: Model<string>, stopReason: "aborted" | "error", errorMessage: string): AssistantMessageEvent {
  return {
    type: "error",
    reason: stopReason,
    error: resultMessage(model, stopReason, errorMessage),
  };
}

function limitedStream(
  providerId: string,
  model: Model<string>,
  signal: AbortSignal | undefined,
  start: () => AssistantMessageEventStream,
  extraGates?: ExtraRequestGates,
): AssistantMessageEventStream {
  const response = createAssistantMessageEventStream();
  const admission = extraGates ? acquireProviderGates(providerId, model.id, extraGates, signal) : acquire(providerId, signal);
  void admission.then((release) => {
    if (!release || signal?.aborted) {
      release?.();
      response.push(errorEvent(model, "aborted", "Request cancelled while waiting for provider capacity."));
      return;
    }
    let upstream: AssistantMessageEventStream;
    try {
      upstream = start();
    } catch (error) {
      release();
      response.push(errorEvent(
        model,
        "error",
        error instanceof Error ? error.message : String(error),
      ));
      return;
    }

    void (async () => {
      try {
        for await (const event of upstream) response.push(event);
        response.end(await upstream.result());
      } catch (error) {
        response.push(errorEvent(
          model,
          "error",
          error instanceof Error ? error.message : String(error),
        ));
      } finally {
        release();
      }
    })();
  });
  return response;
}

/** Queue provider stream calls by row id while keeping pi-ai's synchronous stream API. */
export function limitProviderStreams(providerId: string, streams: ProviderStreams, extraGates?: ExtraRequestGates): ProviderStreams {
  return {
    stream: (model, context, options) => limitedStream(
      providerId,
      model,
      options?.signal,
      () => streams.stream(model, context, options),
      extraGates,
    ),
    streamSimple: (model, context, options) => limitedStream(
      providerId,
      model,
      options?.signal,
      () => streams.streamSimple(model, context, options),
      extraGates,
    ),
    ...(streams.fetchDeferred ? {
      fetchDeferred: (model, handle, options) => limitedStream(
        providerId,
        model,
        options?.signal,
        () => streams.fetchDeferred!(model, handle, options),
      ),
    } : {}),
    ...(streams.cancelDeferred ? {
      cancelDeferred: (model, handle, options) => streams.cancelDeferred!(model, handle, options),
    } : {}),
  };
}
