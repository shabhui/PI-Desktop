import { Type } from "typebox";
import type { AgentActivity } from "@pi-desktop/shared";
import { waitForOperation } from "./extensions/operation.js";
import type { DelegationRecord } from "./runtime.js";

const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 900;
const MAX_RESULT_CHARS = 50_000;

export const delegationWaitParameters = Type.Object({
  delegationIds: Type.Optional(Type.Array(Type.String(), { description: "Task delegation IDs. Omit to wait for all currently running delegates." })),
  mode: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("any")])),
  minCompleted: Type.Optional(Type.Integer({ minimum: 1, description: "In any mode, wait for at least this many targets to finish (default 1)." })),
  timeoutSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: MAX_TIMEOUT_SECONDS, description: `Defaults to ${DEFAULT_TIMEOUT_SECONDS} seconds.` })),
});

function delegationWaitOptions(params: Record<string, unknown>) {
  return {
    ids: Array.isArray(params.delegationIds) ? [...new Set(params.delegationIds.map(String))] : [],
    any: params.mode === "any",
    minimum: typeof params.minCompleted === "number" ? Math.max(1, Math.floor(params.minCompleted)) : 1,
    timeout: typeof params.timeoutSeconds === "number"
      ? Math.min(MAX_TIMEOUT_SECONDS, Math.max(1, Math.floor(params.timeoutSeconds))) : DEFAULT_TIMEOUT_SECONDS,
  };
}

/** Join the completion signals only. Neither a timeout nor a parent interrupt cancels a child. */
function waitForDelegations(
  targets: DelegationRecord[], required: number, seconds: number, signal: AbortSignal,
): Promise<"completed" | "timeout" | "interrupted"> {
  const running = targets.filter(record => record.status === "running");
  let remaining = required - (targets.length - running.length);
  if (remaining <= 0) return Promise.resolve("completed");
  if (signal.aborted) return Promise.resolve("interrupted");
  return new Promise(resolve => {
    const finish = (status: "completed" | "timeout" | "interrupted") => {
      clearTimeout(timer);
      signal.removeEventListener("abort", interrupt);
      resolve(status);
    };
    const interrupt = () => finish("interrupted");
    const timer = setTimeout(() => finish("timeout"), seconds * 1000);
    signal.addEventListener("abort", interrupt, { once: true });
    for (const record of running) {
      void record.completion.then(() => { if (--remaining === 0) finish("completed"); });
    }
  });
}

/** Keep the model text and structured result in sync: omitted reports remain deliverable. */
function formatDelegationWait(
  targets: DelegationRecord[], note: string, summary: (record: DelegationRecord) => Record<string, unknown>,
  reportText: (record: DelegationRecord) => string,
) {
  const returned: DelegationRecord[] = [];
  const parts = note ? [note.slice(0, 2_000)] : [];
  let remaining = MAX_RESULT_CHARS - (parts[0]?.length ?? 0) - 128;
  let omitted = 0;
  const delegations = targets.map(record => {
    const report = reportText(record);
    const block = `## ${record.agentName} (${record.delegationId}) — ${record.status}\n${report}`;
    if (block.length + 2 > remaining) {
      omitted++;
      return { ...summary(record), omitted: true };
    }
    remaining -= block.length + 2;
    parts.push(block);
    if (record.status !== "running") returned.push(record);
    return { ...summary(record), report };
  });
  if (omitted) parts.push(`[${omitted} result(s) omitted to protect context. Call TaskWait with individual delegationIds to read them.]`);
  return { text: parts.join("\n\n"), delegations, returned };
}

export function waitingActivity(targets: DelegationRecord[], since: number): AgentActivity {
  const agents = targets.filter(record => record.status === "running").map(record => ({
    name: record.agentName,
    ...(record.lastPhase ? { lastPhase: record.lastPhase } : {}),
    ...(record.lastToolName ? { lastToolName: record.lastToolName } : {}),
  }));
  return { phase: "waiting-subagents", since, subagentCount: agents.length, ...(agents.length ? { agents } : {}) };
}

type WaitContext = {
  signal: AbortSignal;
  records: ReadonlyMap<string, DelegationRecord>;
  loadArchive: () => Promise<void>;
  restore: (id: string) => DelegationRecord | undefined;
  observe: (targets: DelegationRecord[]) => () => void;
  summary: (record: DelegationRecord) => Record<string, unknown>;
  reportText: (record: DelegationRecord) => string;
  acknowledge: (returned: DelegationRecord[]) => void;
};

export async function executeDelegationWait(params: Record<string, unknown>, context: WaitContext) {
  const { signal, records } = context;
  const { ids, any, minimum, timeout } = delegationWaitOptions(params);
  const interrupted = () => ({
    content: [{ type: "text" as const, text: signal.reason === "steering"
      ? "Interrupted by new user input. Handle the user's message first. Unfinished delegates keep working."
      : "TaskWait interrupted. Unfinished delegates keep working and their reports remain available." }],
    details: { status: "interrupted", delegations: [] },
  });
  if (signal.aborted) return interrupted();
  if (ids.some(id => !records.has(id))) {
    try {
      await waitForOperation(context.loadArchive(), signal);
    } catch (error) {
      if (signal.aborted) return interrupted();
      throw error;
    }
  }
  if (signal.aborted) return interrupted();
  const unknownIds: string[] = [];
  const targets = ids.length ? [] : [...records.values()].filter(record => record.status === "running");
  for (const id of ids) {
    const record = records.get(id) ?? context.restore(id);
    if (record) targets.push(record);
    else unknownIds.push(id);
  }
  const required = any ? Math.min(minimum, targets.length) : targets.length;
  let status: "completed" | "timeout" | "interrupted" = "completed";
  if (targets.filter(record => record.status !== "running").length < required) {
    const unsubscribe = context.observe(targets);
    try {
      status = await waitForDelegations(targets, required, timeout, signal);
    } finally {
      unsubscribe();
    }
  }
  if (status === "interrupted" || signal.aborted) return interrupted();
  const note = [
    !ids.length && !targets.length ? "No subagents are currently running." : "",
    status === "timeout" ? `Still running after ${timeout}s. Unfinished delegates keep working and report automatically.` : "",
    unknownIds.length ? `Unknown delegation ids (not found in this session): ${unknownIds.join(", ")}.` : "",
  ].filter(Boolean).join("\n");
  const { text, delegations, returned } = formatDelegationWait(targets, note, context.summary, context.reportText);
  // ackDeliveries treats an empty list as *all* claims. Never acknowledge on an empty join.
  if (returned.length) context.acknowledge(returned);
  return { content: [{ type: "text" as const, text }], details: { status, delegations, ...(unknownIds.length ? { unknownIds } : {}) } };
}
