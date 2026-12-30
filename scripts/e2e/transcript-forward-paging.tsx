import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import type { Result, SessionSummary, UiMessage } from "@pi-desktop/shared";
import { IPC } from "@pi-desktop/shared/protocol";
import { SessionPane } from "../../apps/desktop/src/components/SessionPane";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import type { SessionHistoryReadOptions } from "../../apps/desktop/src/lib/api";

const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function assert(value: unknown, label: string): asserts value {
  if (!value) throw new Error(label);
}
async function until(predicate: () => boolean, label: string) {
  const deadline = performance.now() + 6000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(label);
    await frame();
  }
}

declare global { var transcriptForwardPagingProbe: () => Promise<unknown>; }
/** Exercise original append-only reading through SessionPane, with synthetic IO. */
globalThis.transcriptForwardPagingProbe = async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const original = useAppStore.getState();
  const originalBridge = window.piDesktop;
  const id = "synthetic-original-later-reading";
  const createdAt = "2026-11-28T00:00:00Z";
  const row = (index: number, role: UiMessage["role"], content: string): UiMessage => ({
    id: `original-${index}`, role, content, status: "complete", createdAt,
  });
  const messages: UiMessage[] = [row(0, "user", "Inspect this synthetic project")];
  for (let index = 1; index <= 700; index++) messages.push({
    ...row(index, "tool", `Synthetic read ${index}`), toolName: "Read", toolCallId: `call-${index}`,
    toolStatus: "success", toolArgs: { path: `fixture-${index}.ts` },
    toolResult: { details: { content: `Synthetic read ${index}` } },
  });
  messages.push(row(701, "assistant", "LATEST SYNTHETIC ANSWER: complete."));
  const summary: SessionSummary = { id, title: "Original later reading", createdAt, updatedAt: createdAt,
    mode: "agent", permissionMode: "ask", thinkingLevel: "off", providerId: "fixture", modelId: "fixture",
    messageCount: messages.length };
  const reads: unknown[] = [];
  const samples: unknown[] = [];
  const baselineObservations: string[] = [];
  const errors: string[] = [];
  let deferred: (() => void) | undefined;
  let deferNext = false;
  window.piDesktop = { channels: IPC, platform: "win32", on: () => () => {},
    invoke: async <T,>(channel: string, ...args: unknown[]): Promise<Result<T>> => {
      assert(channel === IPC.invoke.sessionGet, `Unexpected IPC: ${channel}`);
      const input = args[0] as SessionHistoryReadOptions & { id: string };
      assert(input.id === id && input.messageLimit && input.messageLimit <= 100,
        "Unexpected real or unbounded session read");
      const around = input.messageAround ? messages.findIndex(message => message.id === input.messageAround) : -1;
      const end = Math.min(messages.length, around >= 0
        ? around + Math.floor(input.messageLimit / 2) + 1 : input.messageBefore ?? messages.length);
      const start = Math.max(0, end - input.messageLimit);
      reads.push({ ...input, start, end });
      if (deferNext) { deferNext = false; await new Promise<void>(resolve => { deferred = resolve; }); }
      return { ok: true, data: { session: { ...summary, messages: messages.slice(start, end),
        messageStart: start, messageEnd: end, hasMoreBefore: start > 0, hasMoreAfter: end < messages.length } } as T };
    },
  };
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column;background:var(--ds-bg-primary)";
  document.body.append(host);
  const root = createRoot(host, { onUncaughtError: error => errors.push(String(error)) });
  const state = () => useAppStore.getState();
  const view = () => state().transcriptViews[id];
  const process = () => host.querySelector<HTMLButtonElement>(".turn-process > .tool-activity-header");
  const group = () => host.querySelector<HTMLButtonElement>(".turn-process .process-activity-group > .tool-activity-header");
  const detail = () => host.querySelector<HTMLButtonElement>('[data-message-id="original-50"] .tool-row-header');
  const later = () => host.querySelector<HTMLButtonElement>(".transcript-load-later");
  const open = (button: HTMLButtonElement | null) => button?.getAttribute("aria-expanded") === "true";
  const settle = async () => { for (let index = 0; index < 12; index++) await frame(); };
  const sample = (phase: string) => samples.push({ phase, start: view()?.messageStart, end: view()?.messageEnd,
    count: view()?.messages.length, process: open(process()), group: open(group()), detail: open(detail()), reads: reads.length });
  const loadLater = async () => {
    const before = view()!.messageEnd!;
    const button = later();
    assert(button && !button.disabled, "Missing enabled load-later control");
    button.scrollIntoView({ block: "nearest" });
    flushSync(() => button.click());
    await until(() => !view()?.loading && view()!.messageEnd! > before, "Later page did not advance");
    await settle();
  };
  try {
    useAppStore.setState({ sessions: [summary], activeSessionId: id, selectingSessionId: undefined,
      retainedSessionIds: [id], retainedTranscripts: {}, messages: messages.slice(-100),
      transcriptViews: {}, sessionHistory: { [id]: { messageStart: 602, messageEnd: 702, hasMoreBefore: true } },
      sessionCompactions: {}, providers: [], providerModels: {}, pendingPlans: {}, pendingAsks: {},
      pendingPermissions: {}, planningStates: {}, runningSessions: {}, isRunning: false,
      agentStatuses: {}, latestTurnResults: {}, queuedPrompts: {}, notifications: [], page: "chat", workspace: undefined,
      settings: { ...original.settings, smoothStreaming: false },
    });
    await state().navigateTranscript({ sessionId: id, messageId: "original-50", query: "Synthetic" });
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><div className="session-panes">
      <SessionPane sessionId={id} visible />
    </div></I18nextProvider>));
    await until(() => Boolean(detail()), "Search did not reveal the tool detail");
    await settle();
    for (const target of [process, group, detail]) {
      const button = target();
      assert(button, "Missing original disclosure control");
      if (open(button)) flushSync(() => button.click());
      flushSync(() => target()!.click());
      await settle();
      assert(open(target()), "Explicit expansion did not open");
    }
    const firstId = view()!.messages[0].id;
    const initialStart = view()!.messageStart;
    for (let index = 0; index < 7; index++) {
      await loadLater();
      sample(`expanded-later-${index}`);
      assert(view()!.messageStart === initialStart && view()!.messages[0].id === firstId,
        "Later loading discarded already-read history");
      assert(open(process()) && open(group()) && open(detail()), "Later loading closed an explicit disclosure");
      assert(view()!.focus?.messageId === "original-50", "Later loading discarded the search selection");
    }
    assert(view()!.messages.length > 400, "The path must cross the removed four-page cutoff");
    const beforeCollapseStart = view()!.messageStart;
    flushSync(() => process()!.click());
    assert(!open(process()), "The explicit collapse did not apply");
    // Original underfill paging can prepend the missing start of this turn.
    // Its first-message identity then changes and search reveals the new key.
    // Record that baseline limitation; do not redesign production disclosure.
    await until(() => !view()?.hasMoreBefore && !view()?.loading, "Original underfill did not reach the first page");
    await settle();
    if (open(process())) {
      assert(view()!.messageStart !== beforeCollapseStart, "Collapse was lost without a preceding-page transition");
      baselineObservations.push("Prepending the missing turn start changes the disclosure key and can reopen the active search result.");
      sample("original-prepend-rekey");
    }
    for (const target of [process, group, detail]) {
      const button = target();
      assert(button, "Missing disclosure after original prepend");
      if (!open(button)) flushSync(() => button.click());
      await settle();
    }
    flushSync(() => process()!.click());
    await settle();
    assert(!open(process()), "Process did not collapse");
    await loadLater();
    sample("collapsed-later");
    assert(!open(process()), "Later loading reopened the explicitly collapsed process");
    flushSync(() => process()!.click());
    await settle();
    assert(open(group()) && open(detail()), "Reopening the process lost nested explicit choices");
    for (let index = 0; index < 8 && view()?.hasMoreAfter; index++) await loadLater();
    assert(!view()?.hasMoreAfter && !later(), "Latest page still offers later loading");
    assert(host.querySelector('[data-message-id="original-701"]')?.textContent?.includes("LATEST SYNTHETIC ANSWER"),
      "Latest answer is missing");
    assert(state().messages.length === 100, "Reading changed the live/model cache");
    sample("latest");
    await state().navigateTranscript({ sessionId: id, messageId: "original-50", query: "Synthetic" });
    await settle();
    deferNext = true;
    const beforeReads = reads.length;
    flushSync(() => { later()!.click(); later()!.click(); });
    await until(() => Boolean(deferred), "Deferred read did not start");
    assert(reads.length === beforeReads + 1 && later()?.disabled, "Duplicate later read escaped ownership");
    const jump = host.querySelector<HTMLButtonElement>(".jump-latest-btn");
    assert(jump, "Missing jump-to-latest control");
    flushSync(() => jump.click());
    await until(() => !view(), "Jump did not leave search reading");
    deferred!();
    await settle();
    // Original underfill may create an ordinary historical view of the live
    // tail after arrival. That is not ownership by the retired search read.
    assert(!view()?.focus && !view()?.hasMoreAfter && !later(), "A stale later read restored the previous search");
    assert(!view()?.messages.some(message => message.id === "original-81"), "The retired later response was merged");
    assert(host.querySelector('[data-message-id="original-701"]')?.textContent?.includes("LATEST SYNTHETIC ANSWER"),
      "Latest answer was lost after the retired response");
    sample("stale-response-retired");
    assert(errors.length === 0, errors.join("; "));
    return { ok: true, reads, samples, baselineObservations };
  } catch (error) {
    sample("failure");
    return { ok: false, error: String(error), reads, samples, baselineObservations, errors };
  } finally {
    deferred?.();
    flushSync(() => root.unmount()); host.remove();
    window.piDesktop = originalBridge;
    useAppStore.setState(original, true);
  }
};
