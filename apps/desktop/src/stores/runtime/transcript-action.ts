import type { api } from "../../lib/api";
import { requestPrompt } from "../../lib/continuation-source";
import { isRemoteSession } from "../../lib/remote-session-safety";
import type { SessionRuntime } from "./session-runtime";
import type { StoreAccess } from "../slices/types";

export function runTranscriptActionOnce(
  pending: Map<string, Promise<void>>,
  key: string,
  run: () => Promise<void>,
  notifySlow?: () => void,
): Promise<void> {
  const active = pending.get(key);
  if (active) return active;
  const action = run();
  const timer = notifySlow && setTimeout(notifySlow, 800);
  const result = action.finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    pending.delete(key);
  });
  pending.set(key, result);
  return result;
}

/** Load canonical action input only when an explicit action targets old history. */
export async function prepareTranscriptAction(
  { get, set }: StoreAccess,
  runtime: Pick<SessionRuntime, "loadFullSessionMessages" | "cacheSessionTranscript">,
  messageId: string,
  signal?: AbortSignal,
  focused?: { action: "edit" | "retry" | "submit"; read: typeof api.getSession },
) {
  const state = get();
  const id = state.activeSessionId;
  if (signal?.aborted || !id || state.isRunning || state.selectingSessionId) return null;
  const history = state.sessionHistory[id];
  const index = state.messages.findIndex((message) => message.id === messageId);
  if (!history?.hasMoreBefore && !history?.contentLimited && index >= 0) return state;
  const stillCurrent = () => {
    const current = get();
    return !signal?.aborted && current.activeSessionId === id && !current.isRunning &&
      !current.selectingSessionId && current.messages === state.messages;
  };
  let messages;
  try {
    if (focused && index >= 0 && !id.startsWith("native-pi:") &&
        !isRemoteSession(state.sessions?.find(session => session.id === id) ?? { id })) {
      const target = state.messages[index];
      const prompt = focused.action === "retry" ? requestPrompt(state.messages, index) : target;
      if (prompt?.role === "user") {
        if (prompt.sessionMessage) return null;
        if (focused.action === "submit") return state;
        const { session } = await focused.read(id, {
          messageAround: prompt.id, messageLimit: 1, contentLimit: 64 * 1024,
        });
        if (!stillCurrent() || session?.id !== id) return null;
        const original = session.messages.find(message => message.id === prompt.id);
        if (original?.role !== "user" || original.sessionMessage) return null;
        return { ...get(), messages: state.messages.map(message => message === prompt ? original : message) };
      }
    }
    // Cache ownership is checked after this asynchronous read, too: a new
    // turn may have already appended a live tail while the read was pending.
    messages = await runtime.loadFullSessionMessages(id, false);
  } catch (error) {
    if (!signal?.aborted && get().activeSessionId === id)
      get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    return null;
  }
  const current = get();
  if (!messages || !stillCurrent()) return null;
  if (!messages.some((message) => message.id === messageId)) return null;
  runtime.cacheSessionTranscript(id, messages, { messageStart: 0, hasMoreBefore: false });
  set({ messages, sessionHistory: {
    ...current.sessionHistory, [id]: { messageStart: 0, hasMoreBefore: false },
  } });
  return get();
}
